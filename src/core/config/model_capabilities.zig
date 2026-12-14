const std = @import("std");
const types = @import("../shared/types.zig");
const model_provider = @import("model_provider.zig");

pub const ResolvedProviderOptions = struct {
    reasoning: ?types.ReasoningEffort = null,
    fast: bool = false,
    ultrafast: bool = false,
    parallel_tool_calls: ?bool = null,
    prompt_caching: bool = false,
    /// Borrowed gateway provider slugs in preference order. Empty leaves
    /// provider selection to the gateway. The backing memory must outlive
    /// request-body serialization.
    provider_order: []const []const u8 = &.{},
    /// Sends `provider_order` as the gateway's hard `only` restriction
    /// instead of its `order` preference.
    provider_strict: bool = false,
};

pub const ReasoningEffortOptions = struct {
    // Keep unused slots valid when complete capability snapshots are inspected.
    values: [types.ReasoningEffort.max_options]types.ReasoningEffort = @splat(.auto),
    len: usize = 0,

    pub fn fromSlice(source: []const types.ReasoningEffort) ReasoningEffortOptions {
        var result: ReasoningEffortOptions = .{};
        result.len = @min(source.len, result.values.len);
        for (source[0..result.len], 0..) |value, index| result.values[index] = value;
        return result;
    }

    pub fn slice(self: *const ReasoningEffortOptions) []const types.ReasoningEffort {
        return self.values[0..self.len];
    }
};

pub const ImageInputSupport = enum {
    unknown,
    non_native,
    native,
};

pub const GatewayMetadata = struct {
    supports_reasoning: bool = false,
    reasoning_efforts: ReasoningEffortOptions = .{},
    supports_fast_mode: bool = false,
    supports_ultrafast_mode: bool = false,
    supports_tool_use: bool = false,
    supports_vision: bool = false,
    supports_file_input: bool = false,
    supports_web_search: bool = false,
    supports_explicit_caching: bool = false,
    supports_implicit_caching: bool = false,
    context_window: ?u32 = null,
    max_output_tokens: ?u32 = null,
};

pub const Capabilities = struct {
    supports_reasoning: bool = false,
    reasoning_efforts: ReasoningEffortOptions = .{},
    supports_fast_mode: bool = false,
    supports_ultrafast_mode: bool = false,
    intrinsic_fast: bool = false,
    supports_tool_use: bool = false,
    supports_vision: bool = false,
    supports_file_input: bool = false,
    image_input_support: ImageInputSupport = .unknown,
    supports_web_search: bool = false,
    supports_explicit_caching: bool = false,
    supports_implicit_caching: bool = false,
    parallel_tool_calls: ?bool = null,
    context_window: ?u32 = null,
    max_output_tokens: ?u32 = null,
};

pub const ResolveError = error{Cancelled};

pub const Resolver = struct {
    ctx: *anyopaque,
    resolve_fn: *const fn (
        ctx: *anyopaque,
        arena: std.mem.Allocator,
        model: []const u8,
    ) ResolveError!Capabilities,

    pub fn resolve(self: Resolver, arena: std.mem.Allocator, model: []const u8) ResolveError!Capabilities {
        return self.resolve_fn(self.ctx, arena, model);
    }
};

pub fn mergeCapabilities(capabilities_value: Capabilities, gateway_metadata: ?GatewayMetadata) Capabilities {
    var capabilities = capabilities_value;
    if (gateway_metadata) |metadata| {
        capabilities.supports_reasoning = metadata.supports_reasoning or metadata.reasoning_efforts.len > 0;
        capabilities.reasoning_efforts = metadata.reasoning_efforts;
        capabilities.supports_fast_mode = metadata.supports_fast_mode;
        capabilities.supports_ultrafast_mode = metadata.supports_ultrafast_mode;
        capabilities.supports_tool_use = metadata.supports_tool_use;
        capabilities.supports_vision = metadata.supports_vision;
        capabilities.supports_file_input = metadata.supports_file_input;
        capabilities.image_input_support = if (metadata.supports_vision and metadata.supports_file_input)
            .native
        else
            .non_native;
        capabilities.supports_web_search = metadata.supports_web_search;
        capabilities.supports_explicit_caching = metadata.supports_explicit_caching;
        capabilities.supports_implicit_caching = metadata.supports_implicit_caching;
        if (metadata.context_window) |window| capabilities.context_window = window;
        if (metadata.max_output_tokens) |tokens| capabilities.max_output_tokens = tokens;
    }
    return capabilities;
}

pub fn resolveCapabilities(model: []const u8, gateway_metadata: ?GatewayMetadata) Capabilities {
    return mergeCapabilities(capabilitiesForModel(model), gateway_metadata);
}

pub fn capabilitiesForModel(model: []const u8) Capabilities {
    const native_images = supportsNativeImageInput(model);
    return .{
        .intrinsic_fast = std.mem.endsWith(u8, model, "-fast"),
        .supports_vision = native_images,
        .supports_file_input = native_images,
        .image_input_support = if (native_images) .native else .unknown,
    };
}

/// Fallback capabilities for configured OpenAI-compatible providers when a
/// model is omitted from explicit `model_metadata`. Preserves opaque model
/// naming (no `-fast` inference) while recognizing known native-vision
/// multimodal model families so image attachments do not fail closed with
/// `ModelImageCapabilityUnavailable`.
pub fn configuredFallbackCapabilities(model: []const u8) Capabilities {
    if (!supportsNativeImageInput(model)) return .{};
    return .{
        .supports_vision = true,
        .supports_file_input = true,
        .image_input_support = .native,
    };
}

/// Returns true when `model` (bare or provider-prefixed, such as
/// `gemini-2.5-pro`, `google/gemini-2.5-pro`, `vertex/gemini-2.5-flash`,
/// `anthropic/claude-4-sonnet`, or `openai/gpt-4o`) belongs to a known
/// natively multimodal chat model family that accepts inline image input.
/// Text-only, embedding, audio-only, and unknown models return false.
pub fn supportsNativeImageInput(model: []const u8) bool {
    const trimmed = std.mem.trim(u8, model, " \t\r\n");
    if (trimmed.len == 0) return false;
    const base = if (std.mem.findScalarLast(u8, trimmed, '/')) |slash|
        trimmed[slash + 1 ..]
    else
        trimmed;
    if (base.len == 0) return false;

    for ([_][]const u8{
        "embedding",
        "whisper",
        "imagen",
        "veo",
        "moderation",
        "davinci",
        "babbage",
        "curie",
        "ada",
    }) |excluded| {
        if (containsAsciiIgnoreCase(base, excluded)) return false;
    }
    if (startsWithAsciiIgnoreCase(base, "tts-") or containsAsciiIgnoreCase(base, "-tts")) {
        return false;
    }

    // Google Gemini multimodal families (1.5+, 2.0+, 2.5+, 3+, 4+, exp, vision).
    if (startsWithAsciiIgnoreCase(base, "gemini-")) {
        if (startsWithAsciiIgnoreCase(base, "gemini-1.0-pro")) {
            return containsAsciiIgnoreCase(base, "vision");
        }
        return startsWithAsciiIgnoreCase(base, "gemini-2.5") or
            startsWithAsciiIgnoreCase(base, "gemini-2.0") or
            startsWithAsciiIgnoreCase(base, "gemini-1.5") or
            startsWithAsciiIgnoreCase(base, "gemini-3") or
            startsWithAsciiIgnoreCase(base, "gemini-4") or
            startsWithAsciiIgnoreCase(base, "gemini-exp") or
            startsWithAsciiIgnoreCase(base, "gemini-flash") or
            startsWithAsciiIgnoreCase(base, "gemini-pro-vision") or
            startsWithAsciiIgnoreCase(base, "gemini-pro-latest");
    }

    // Anthropic Claude 3, 4, and 5 multimodal families.
    if (startsWithAsciiIgnoreCase(base, "claude-")) {
        return startsWithAsciiIgnoreCase(base, "claude-3") or
            startsWithAsciiIgnoreCase(base, "claude-4") or
            startsWithAsciiIgnoreCase(base, "claude-sonnet-4") or
            startsWithAsciiIgnoreCase(base, "claude-opus-4") or
            startsWithAsciiIgnoreCase(base, "claude-haiku-4") or
            startsWithAsciiIgnoreCase(base, "claude-sonnet-5") or
            startsWithAsciiIgnoreCase(base, "claude-opus-5") or
            startsWithAsciiIgnoreCase(base, "claude-haiku-5");
    }

    // OpenAI GPT-4o, GPT-4.1, GPT-4.5, GPT-4-turbo/vision, GPT-5, o1, o3, o4.
    if (startsWithAsciiIgnoreCase(base, "gpt-4o") or
        startsWithAsciiIgnoreCase(base, "chatgpt-4o") or
        startsWithAsciiIgnoreCase(base, "gpt-4.1") or
        startsWithAsciiIgnoreCase(base, "gpt-4.5") or
        startsWithAsciiIgnoreCase(base, "gpt-4-turbo") or
        startsWithAsciiIgnoreCase(base, "gpt-4-vision") or
        startsWithAsciiIgnoreCase(base, "gpt-5"))
    {
        return true;
    }
    if (std.ascii.eqlIgnoreCase(base, "o3") or startsWithAsciiIgnoreCase(base, "o3-")) {
        return !startsWithAsciiIgnoreCase(base, "o3-mini");
    }
    if (std.ascii.eqlIgnoreCase(base, "o4") or startsWithAsciiIgnoreCase(base, "o4-")) {
        return true;
    }
    if (std.ascii.eqlIgnoreCase(base, "o1") or startsWithAsciiIgnoreCase(base, "o1-")) {
        return !startsWithAsciiIgnoreCase(base, "o1-mini") and
            !startsWithAsciiIgnoreCase(base, "o1-preview");
    }

    return false;
}

fn startsWithAsciiIgnoreCase(haystack: []const u8, prefix: []const u8) bool {
    if (haystack.len < prefix.len) return false;
    return std.ascii.eqlIgnoreCase(haystack[0..prefix.len], prefix);
}

fn containsAsciiIgnoreCase(haystack: []const u8, needle: []const u8) bool {
    if (needle.len == 0) return true;
    if (haystack.len < needle.len) return false;
    const last_start = haystack.len - needle.len;
    var index: usize = 0;
    while (index <= last_start) : (index += 1) {
        if (std.ascii.eqlIgnoreCase(haystack[index .. index + needle.len], needle)) return true;
    }
    return false;
}

pub fn resolveForApp(comptime App: type, app: *App, model: []const u8) Capabilities {
    const generic = capabilitiesForModel(model);
    var capabilities = if (comptime @hasDecl(App, "resolvedModelCapabilities"))
        app.resolvedModelCapabilities(model)
    else
        generic;
    capabilities.intrinsic_fast = capabilities.intrinsic_fast or generic.intrinsic_fast;
    return capabilities;
}

// A catalog output limit that fills the whole context window cannot bound a real request, and
// omitting the limit lets some providers stop replies at a few thousand tokens.
const full_window_output_tokens: u32 = 32_768;
const full_window_output_divisor: u32 = 8;

/// Output tokens to request and reserve for one model call, or null to leave the limit unset.
pub fn requestOutputTokens(capabilities: Capabilities) ?u32 {
    const advertised = capabilities.max_output_tokens orelse return null;
    const window = capabilities.context_window orelse return advertised;
    if (advertised < window) return advertised;
    return @min(full_window_output_tokens, window / full_window_output_divisor);
}

test "request output limit bounds full-window catalog limits" {
    const cases = [_]struct {
        capabilities: Capabilities,
        expected: ?u32,
    }{
        .{ .capabilities = .{}, .expected = null },
        .{ .capabilities = .{ .max_output_tokens = 32_000 }, .expected = 32_000 },
        .{ .capabilities = .{ .context_window = 256_000 }, .expected = null },
        .{ .capabilities = .{ .context_window = 256_000, .max_output_tokens = 32_000 }, .expected = 32_000 },
        .{ .capabilities = .{ .context_window = 1_000_000, .max_output_tokens = 1_000_000 }, .expected = 32_768 },
        .{ .capabilities = .{ .context_window = 131_072, .max_output_tokens = 131_072 }, .expected = 16_384 },
        .{ .capabilities = .{ .context_window = 128_000, .max_output_tokens = 256_000 }, .expected = 16_000 },
    };
    for (cases) |case| {
        try std.testing.expectEqual(case.expected, requestOutputTokens(case.capabilities));
    }
}

pub fn reasoningEffortSupported(capabilities: Capabilities, effort: types.ReasoningEffort) bool {
    if (effort.isDefault()) return true;
    for (capabilities.reasoning_efforts.slice()) |option| {
        if (option.eql(effort)) return true;
    }
    return false;
}

pub fn reasoningEffortIndex(capabilities: Capabilities, effort: types.ReasoningEffort) usize {
    if (effort.isDefault()) return 0;
    for (capabilities.reasoning_efforts.slice(), 0..) |option, i| {
        if (option.eql(effort)) return i + 1;
    }
    return 0;
}

pub fn reasoningEffortAtIndex(capabilities: Capabilities, index: usize) types.ReasoningEffort {
    if (index == 0 or capabilities.reasoning_efforts.len == 0) return .auto;
    return capabilities.reasoning_efforts.values[(index - 1) % capabilities.reasoning_efforts.len];
}

pub fn reasoningEffortLabelAtIndex(capabilities: *const Capabilities, index: usize) []const u8 {
    if (index == 0 or capabilities.reasoning_efforts.len == 0) return "default";
    return capabilities.reasoning_efforts.values[(index - 1) % capabilities.reasoning_efforts.len].displayLabel();
}

pub fn reasoningEffortOptionCount(capabilities: Capabilities) usize {
    return if (capabilities.reasoning_efforts.len == 0) 0 else capabilities.reasoning_efforts.len + 1;
}

pub fn resolveProviderOptionsForCapabilities(
    capabilities: Capabilities,
    effort: types.ReasoningEffort,
    fast_mode: bool,
) ResolvedProviderOptions {
    var resolved: ResolvedProviderOptions = .{
        .parallel_tool_calls = capabilities.parallel_tool_calls,
    };
    if (!effort.isDefault() and reasoningEffortSupported(capabilities, effort)) {
        resolved.reasoning = effort;
    }
    resolved.fast = fast_mode and capabilities.supports_fast_mode;
    return resolved;
}

/// Ultrafast is an explicit, catalog-verified OpenAI Gateway opt-in. Unlike Fast,
/// unsupported or unknown capabilities must not silently downgrade before sending.
pub fn resolveUltrafastProviderOptions(
    capabilities: Capabilities,
    provider: model_provider.ProviderId,
    model: []const u8,
    effort: types.ReasoningEffort,
    fast_mode: bool,
    ultrafast_mode: bool,
) error{ UltrafastUnavailable, UnsupportedReasoningEffort }!ResolvedProviderOptions {
    // Explicit configured catalogs are a wire contract, not a preference list.
    // Unconfigured models retain their previous omission behavior.
    if (provider == .configured and capabilities.reasoning_efforts.len > 0 and !reasoningEffortSupported(capabilities, effort)) return error.UnsupportedReasoningEffort;
    var options = resolveProviderOptionsForCapabilities(capabilities, effort, fast_mode);
    if (!ultrafast_mode) return options;
    if (provider != .gateway or !std.mem.startsWith(u8, model, "openai/") or !capabilities.supports_ultrafast_mode) {
        return error.UltrafastUnavailable;
    }
    options.fast = false;
    options.ultrafast = true;
    return options;
}

test "Ultrafast requires explicit opt-in and verified OpenAI Gateway capability" {
    const caps = Capabilities{ .supports_fast_mode = true, .supports_ultrafast_mode = true };
    const normal = try resolveUltrafastProviderOptions(caps, .gateway, "openai/gpt-6-astra", .auto, true, false);
    try std.testing.expect(normal.fast and !normal.ultrafast);
    const ultra = try resolveUltrafastProviderOptions(caps, .gateway, "openai/gpt-6-astra", .auto, true, true);
    try std.testing.expect(ultra.ultrafast and !ultra.fast);
    try std.testing.expectError(error.UltrafastUnavailable, resolveUltrafastProviderOptions(.{}, .gateway, "openai/gpt-6-astra", .auto, false, true));
    try std.testing.expectError(error.UltrafastUnavailable, resolveUltrafastProviderOptions(caps, .codex, "openai/gpt-6-astra", .auto, false, true));
    try std.testing.expectError(error.UltrafastUnavailable, resolveUltrafastProviderOptions(caps, .gateway, "anthropic/model", .auto, false, true));
}

test "capabilities infer intrinsic fast identity but not controls from model IDs" {
    const models = [_]struct { id: []const u8, intrinsic_fast: bool }{
        .{ .id = "openai/gpt-5.6-sol", .intrinsic_fast = false },
        .{ .id = "anthropic/claude-opus-4.8", .intrinsic_fast = false },
        .{ .id = "zai/glm-5.2", .intrinsic_fast = false },
        .{ .id = "zai/glm-5.2-fast", .intrinsic_fast = true },
        .{ .id = "provider/breakfast", .intrinsic_fast = false },
    };
    for (models) |model| {
        const capabilities = capabilitiesForModel(model.id);
        try std.testing.expectEqual(@as(usize, 0), capabilities.reasoning_efforts.len);
        try std.testing.expect(!capabilities.supports_fast_mode);
        try std.testing.expectEqual(model.intrinsic_fast, capabilities.intrinsic_fast);
    }
}

test "resolveForApp adds intrinsic fast identity to provider capabilities" {
    const App = struct {
        pub fn resolvedModelCapabilities(_: *@This(), _: []const u8) Capabilities {
            return .{};
        }
    };
    var app = App{};

    try std.testing.expect(resolveForApp(App, &app, "provider/model-fast").intrinsic_fast);
    try std.testing.expect(!resolveForApp(App, &app, "provider/model-default").intrinsic_fast);
}

test "mergeCapabilities preserves provider controls and supplied fallback policy" {
    const efforts = [_]types.ReasoningEffort{
        types.ReasoningEffort.literal("future-tier"),
        types.ReasoningEffort.literal("high"),
    };
    const capabilities = mergeCapabilities(.{ .intrinsic_fast = true }, .{
        .reasoning_efforts = .fromSlice(&efforts),
        .supports_fast_mode = true,
        .supports_tool_use = true,
        .supports_vision = true,
        .supports_file_input = true,
        .supports_web_search = true,
        .supports_explicit_caching = true,
        .supports_implicit_caching = true,
        .context_window = 300_000,
        .max_output_tokens = 32_000,
    });

    try std.testing.expect(capabilities.supports_reasoning);
    try std.testing.expect(capabilities.intrinsic_fast);
    try std.testing.expectEqual(@as(usize, 2), capabilities.reasoning_efforts.len);
    try std.testing.expectEqualStrings("future-tier", capabilities.reasoning_efforts.values[0].label());
    try std.testing.expect(capabilities.supports_fast_mode);
    try std.testing.expect(capabilities.supports_tool_use);
    try std.testing.expect(capabilities.supports_vision);
    try std.testing.expect(capabilities.supports_file_input);
    try std.testing.expect(capabilities.supports_web_search);
    try std.testing.expect(capabilities.supports_explicit_caching);
    try std.testing.expect(capabilities.supports_implicit_caching);
    try std.testing.expectEqual(@as(?u32, 300_000), capabilities.context_window);
    try std.testing.expectEqual(@as(?u32, 32_000), capabilities.max_output_tokens);
}

test "image input support distinguishes unknown native and non native capability" {
    try std.testing.expectEqual(
        ImageInputSupport.unknown,
        capabilitiesForModel("provider/unknown").image_input_support,
    );

    const native = mergeCapabilities(.{}, .{
        .supports_vision = true,
        .supports_file_input = true,
    });
    try std.testing.expectEqual(ImageInputSupport.native, native.image_input_support);

    const non_native = mergeCapabilities(.{}, .{
        .supports_vision = true,
        .supports_file_input = false,
    });
    try std.testing.expectEqual(ImageInputSupport.non_native, non_native.image_input_support);
}

test "reasoning effort picker helpers prepend default and preserve Gateway order" {
    const efforts = [_]types.ReasoningEffort{
        types.ReasoningEffort.literal("future-tier"),
        types.ReasoningEffort.literal("high"),
    };
    const capabilities = Capabilities{ .reasoning_efforts = .fromSlice(&efforts) };

    try std.testing.expectEqual(@as(usize, 3), reasoningEffortOptionCount(capabilities));
    try std.testing.expect(reasoningEffortAtIndex(capabilities, 0).isDefault());
    try std.testing.expectEqualStrings("future-tier", reasoningEffortLabelAtIndex(&capabilities, 1));
    try std.testing.expectEqualStrings("high", reasoningEffortLabelAtIndex(&capabilities, 2));
    try std.testing.expectEqual(@as(usize, 1), reasoningEffortIndex(capabilities, types.ReasoningEffort.literal("future-tier")));
    try std.testing.expectEqual(@as(usize, 0), reasoningEffortIndex(capabilities, types.ReasoningEffort.literal("stale")));
}

test "request controls form a total fail-closed state machine" {
    const declared_efforts = [_]types.ReasoningEffort{types.ReasoningEffort.literal("future-tier")};
    const selected = types.ReasoningEffort.literal("future-tier");
    const stale = types.ReasoningEffort.literal("stale");
    const cases = [_]struct {
        capabilities: Capabilities,
        effort: types.ReasoningEffort,
        fast_mode: bool,
        expected_effort: ?[]const u8,
        expected_fast: bool,
    }{
        .{ .capabilities = .{}, .effort = .auto, .fast_mode = false, .expected_effort = null, .expected_fast = false },
        .{ .capabilities = .{}, .effort = selected, .fast_mode = true, .expected_effort = null, .expected_fast = false },
        .{ .capabilities = .{ .reasoning_efforts = .fromSlice(&declared_efforts) }, .effort = .auto, .fast_mode = false, .expected_effort = null, .expected_fast = false },
        .{ .capabilities = .{ .reasoning_efforts = .fromSlice(&declared_efforts) }, .effort = selected, .fast_mode = false, .expected_effort = "future-tier", .expected_fast = false },
        .{ .capabilities = .{ .reasoning_efforts = .fromSlice(&declared_efforts) }, .effort = stale, .fast_mode = false, .expected_effort = null, .expected_fast = false },
        .{ .capabilities = .{ .supports_fast_mode = true }, .effort = .auto, .fast_mode = true, .expected_effort = null, .expected_fast = true },
        .{ .capabilities = .{ .reasoning_efforts = .fromSlice(&declared_efforts), .supports_fast_mode = true }, .effort = selected, .fast_mode = true, .expected_effort = "future-tier", .expected_fast = true },
    };

    for (cases) |case| {
        const resolved = resolveProviderOptionsForCapabilities(case.capabilities, case.effort, case.fast_mode);
        try std.testing.expectEqual(case.expected_fast, resolved.fast);
        if (case.expected_effort) |expected| {
            try std.testing.expectEqualStrings(expected, resolved.reasoning.?.label());
        } else {
            try std.testing.expect(resolved.reasoning == null);
        }
    }
}

test "request controls remain safe across repeated state transitions" {
    const declared_efforts = [_]types.ReasoningEffort{
        types.ReasoningEffort.literal("future-tier"),
        types.ReasoningEffort.literal("high"),
    };
    const states = [_]struct {
        capabilities: Capabilities,
        effort: types.ReasoningEffort,
        fast_mode: bool,
    }{
        .{ .capabilities = .{}, .effort = .auto, .fast_mode = false },
        .{ .capabilities = .{}, .effort = types.ReasoningEffort.literal("future-tier"), .fast_mode = true },
        .{ .capabilities = .{ .reasoning_efforts = .fromSlice(&declared_efforts) }, .effort = types.ReasoningEffort.literal("future-tier"), .fast_mode = true },
        .{ .capabilities = .{ .reasoning_efforts = .fromSlice(&declared_efforts), .supports_fast_mode = true }, .effort = types.ReasoningEffort.literal("high"), .fast_mode = true },
        .{ .capabilities = .{ .supports_fast_mode = true }, .effort = types.ReasoningEffort.literal("stale"), .fast_mode = false },
    };

    var transition: usize = 0;
    while (transition < 1_000) : (transition += 1) {
        const state = states[transition % states.len];
        const resolved = resolveProviderOptionsForCapabilities(state.capabilities, state.effort, state.fast_mode);
        if (resolved.reasoning) |effort| {
            try std.testing.expect(reasoningEffortSupported(state.capabilities, effort));
            try std.testing.expect(effort.eql(state.effort));
        }
        try std.testing.expect(!resolved.fast or (state.fast_mode and state.capabilities.supports_fast_mode));
    }
}

test "generic fallback capabilities contain no vendor policy" {
    const fallback = capabilitiesForModel("anthropic/claude-any");
    try std.testing.expect(fallback.context_window == null);
}

test "configured reasoning selection rejects undeclared effort instead of silently falling back" {
    const custom = model_provider.parse("custom").?;
    const allowed = [_]types.ReasoningEffort{ types.ReasoningEffort.literal("low"), types.ReasoningEffort.literal("high") };
    const caps: Capabilities = .{ .supports_reasoning = true, .reasoning_efforts = .fromSlice(&allowed) };
    const selected = try resolveUltrafastProviderOptions(caps, custom, "opaque-model", types.ReasoningEffort.literal("low"), false, false);
    try std.testing.expectEqualStrings("low", selected.reasoning.?.label());
    try std.testing.expectError(error.UnsupportedReasoningEffort, resolveUltrafastProviderOptions(caps, custom, "opaque-model", types.ReasoningEffort.literal("minimal"), false, false));
    const default = try resolveUltrafastProviderOptions(caps, custom, "opaque-model", .auto, false, false);
    try std.testing.expect(default.reasoning == null);
    const legacy = try resolveUltrafastProviderOptions(.{}, custom, "opaque-model", types.ReasoningEffort.literal("low"), false, false);
    try std.testing.expect(legacy.reasoning == null);
}

test "native multimodal model families advertise native image support while text-only models stay unknown" {
    const native_models = [_][]const u8{
        "gemini-2.5-pro",
        "gemini-2.5-flash",
        "gemini-2.5-flash-lite",
        "gemini-2.0-flash",
        "gemini-3-pro",
        "gemini-4-neon",
        "google/gemini-2.5-pro",
        "vertex/gemini-2.5-pro",
        "gemini/gemini-2.5-flash",
        "models/gemini-2.5-pro",
        "claude-3-5-sonnet",
        "claude-3.7-sonnet",
        "claude-4-sonnet",
        "anthropic/claude-opus-4.6",
        "anthropic/claude-sonnet-4",
        "gpt-4o",
        "gpt-4o-mini",
        "openai/gpt-4o",
        "gpt-4.1",
        "openai/gpt-4.1-mini",
        "gpt-5",
        "openai/gpt-5.4",
        "o3",
        "openai/o3-pro",
        "o4-mini",
        "openai/o4-mini",
    };
    for (native_models) |id| {
        try std.testing.expect(supportsNativeImageInput(id));
        const generic = capabilitiesForModel(id);
        try std.testing.expect(generic.supports_vision);
        try std.testing.expect(generic.supports_file_input);
        try std.testing.expectEqual(ImageInputSupport.native, generic.image_input_support);
        const configured = configuredFallbackCapabilities(id);
        try std.testing.expect(configured.supports_vision);
        try std.testing.expect(configured.supports_file_input);
        try std.testing.expectEqual(ImageInputSupport.native, configured.image_input_support);
        try std.testing.expect(!configured.intrinsic_fast);
    }

    const non_vision_or_unknown = [_][]const u8{
        "provider/unknown",
        "zai/glm-4.6",
        "moonshotai/kimi-k3",
        "gpt-3.5-turbo",
        "gpt-4",
        "o1-mini",
        "o1-preview",
        "o3-mini",
        "claude-2.1",
        "claude-instant-1.2",
        "anthropic/claude-any",
        "gemini-1.0-pro",
        "gemini-embedding-001",
        "text-embedding-3-large",
        "deepseek-chat",
        "llama-3-8b",
        "missing-fast",
    };
    for (non_vision_or_unknown) |id| {
        try std.testing.expect(!supportsNativeImageInput(id));
        try std.testing.expectEqual(ImageInputSupport.unknown, capabilitiesForModel(id).image_input_support);
        try std.testing.expectEqual(ImageInputSupport.unknown, configuredFallbackCapabilities(id).image_input_support);
    }

    // Authoritative catalog metadata can still explicitly disable vision.
    const explicit_off = resolveCapabilities("gemini-2.5-pro", .{
        .supports_vision = false,
        .supports_file_input = false,
    });
    try std.testing.expect(!explicit_off.supports_vision);
    try std.testing.expectEqual(ImageInputSupport.non_native, explicit_off.image_input_support);
}
