//! Config-gated capability selection: ask the decision model to pick the
//! contract capability/realisation instead of the deterministic keyword rules in
//! realisation_selection.classifyDeliverable. Loads the live workspace OmniForm
//! declaration (`omniform/company.json`, falling back to `definition.seed`) and
//! applies a fast deterministic Top-12 lexical pre-filter so large company
//! catalogs stay bounded to at most 15 capability candidates (<= 12 dynamic
//! promoted capabilities + 3 starter baselines), each summarized on a single
//! line <= 140 bytes.
//!
//! Enable with OMOS_CONTRACT_SELECT=ollaya. The legacy
//! OMOS_OLLAYA_CONTRACT_SELECT=1 flag remains accepted as an alias.
//!
//! Transport is pluggable via classification.zig:
//!   - Default `/v1/systemone` (`winnow:e4b`) when OMOS_CLASSIFIER_API is
//!     `"systemone"` or unset with `winnow:`/`laya:` models.
//!   - OpenAI-compatible `/v1/chat/completions` when OMOS_CLASSIFIER_API=openai,
//!     OMOS_CLASSIFIER_URL contains `/chat/completions`, or OMOS_CLASSIFIER_MODEL
//!     is a non-`winnow`/`laya` model (e.g. `qwen3.5:4b`, `arch-router:1.5b`,
//!     `gemma4:e4b`, `nemotron-nano:4b`).
const std = @import("std");
const builtin = @import("builtin");
const classification = @import("classification.zig");
const request_plan = @import("request_plan.zig");
const definition = @import("definition.zig");
const sort_utils = @import("../shared/sort_utils.zig");
const io = @import("../shared/io.zig");

pub const flag = "OMOS_CONTRACT_SELECT";
pub const flag_value = "ollaya";
pub const legacy_flag = "OMOS_OLLAYA_CONTRACT_SELECT";
pub const model_name = "winnow:e4b";
pub const question_id = "capability";
pub const instructions = "Which capability best fits this request?";
pub const confidence_threshold: f64 = 0.5;

/// Hard cap on dynamically promoted (non-starter) capabilities sent to the
/// decision model. Combined with the 3 starter baselines (`general_task`,
/// `coding_task`, `job_application`), at most 15 capability candidates are
/// ever offered regardless of total workspace catalog size.
pub const MAX_DYNAMIC_CANDIDATES: usize = 12;

/// Hard cap on each candidate's single-line summary sent to the decision model.
pub const MAX_DESCRIPTION_CHARS: usize = 140;

const max_prompt_tokens: usize = 64;
const max_prompt_token_bytes: usize = 64;
const max_prompt_token_buf: usize = 2048;

const starter_ids = [_][]const u8{
    "general_task",
    "coding_task",
    "job_application",
};

const stop_words = [_][]const u8{
    "the",   "and",   "for",    "that",  "this",   "with", "from",
    "have",  "has",   "had",    "are",   "was",    "were", "will",
    "would", "could", "should", "can",   "not",    "but",  "you",
    "your",  "our",   "their",  "they",  "them",   "what", "which",
    "who",   "whom",  "when",   "where", "why",    "how",  "all",
    "any",   "both",  "each",   "more",  "most",   "some", "such",
    "only",  "own",   "same",   "than",  "too",    "very", "just",
    "into",  "over",  "after",  "about", "please", "help", "want",
    "need",  "make",  "use",    "using", "does",   "did",  "doing",
    "been",  "being", "here",   "there", "then",   "also", "get",
    "got",   "let",   "may",    "might", "now",    "out",  "its",
};

/// Extra candidate options that are not declared capabilities. They are offered
/// to the model but deliberately not mapped to a capability, so choosing one
/// exercises the fallback path.
const candidate_options = [_]classification.Choice{
    .{ .label = "retrieval", .description = "Retrieve or look up information, answer questions about stored records or data." },
    .{ .label = "no_contract", .description = "A trivial conversational question that needs no durable capability or contract." },
};

pub const Candidate = struct {
    id: []const u8,
    name: []const u8,
    summary: []const u8,
    score: u32 = 0,
    is_starter: bool = false,
};

pub const Selection = struct {
    capability_id: []const u8,
    builtin: ?request_plan.Capability = null,
    confidence: f64 = 0,
};

pub const Trace = struct {
    attempted: bool = false,
    choice: []const u8 = "",
    confidence: f64 = 0,
    mapped: ?request_plan.Capability = null,
    capability_id: ?[]const u8 = null,
    fallback: bool = false,
};

pub fn gateEnabled(value: ?[]const u8, legacy: ?[]const u8) bool {
    if (value) |v| return std.mem.eql(u8, v, flag_value);
    if (legacy) |v| return std.mem.eql(u8, v, "1");
    return false;
}

pub fn enabled() bool {
    return gateEnabled(io.getenv(flag), io.getenv(legacy_flag));
}

pub fn isStarterCapability(id: []const u8) bool {
    for (starter_ids) |starter| {
        if (std.mem.eql(u8, id, starter)) return true;
    }
    return false;
}

/// Resolve the decision model to use for contract selection. Preserves
/// `winnow:e4b` for `/v1/systemone` when `OMOS_CLASSIFIER_MODEL` is unset or a
/// `laya:` routing model, while honoring explicit non-`winnow`/`laya` OpenAI or
/// Ollama models (such as `qwen3.5:4b`, `arch-router:1.5b`, `gemma4:e4b`, or
/// `nemotron-nano:4b`).
pub fn resolveModel(
    api_env: ?[]const u8,
    url_env: ?[]const u8,
    classifier_model_env: ?[]const u8,
    contract_model_env: ?[]const u8,
) []const u8 {
    if (contract_model_env) |explicit| {
        const trimmed = std.mem.trim(u8, explicit, " \t\r\n");
        if (trimmed.len > 0) return trimmed;
    }
    if (classifier_model_env) |configured| {
        const trimmed = std.mem.trim(u8, configured, " \t\r\n");
        if (trimmed.len > 0) {
            if (!classification.isSystemOneModel(trimmed)) return trimmed;
            if (std.mem.startsWith(u8, trimmed, "winnow:")) return trimmed;
            if (classification.resolveTransport(api_env, url_env orelse "", trimmed) == .openai_chat) return trimmed;
        }
    }
    return model_name;
}

/// Map an offered choice to a starter request_plan capability.
pub fn mapChoice(choice: []const u8) ?request_plan.Capability {
    if (std.mem.eql(u8, choice, "general_task") or std.mem.eql(u8, choice, "general_task_native")) return .general_task;
    if (std.mem.eql(u8, choice, "coding_task") or std.mem.eql(u8, choice, "coding_task_native")) return .coding_task;
    if (std.mem.eql(u8, choice, "job_application") or std.mem.eql(u8, choice, "job_application_browser")) return .job_application;
    return null;
}

/// Map an offered choice (either a capability ID or one of its declared
/// realisation IDs) to a declared capability ID in `declaration`. Non-capability
/// fallback options (`retrieval`, `no_contract`, `unresolved`, unknown) return
/// `null`.
pub fn mapChoiceInDeclaration(declaration: definition.Declaration, choice: []const u8) ?[]const u8 {
    if (choice.len == 0 or
        std.mem.eql(u8, choice, "retrieval") or
        std.mem.eql(u8, choice, "no_contract") or
        std.mem.eql(u8, choice, "unresolved"))
    {
        return null;
    }
    const spec = definition.spec(declaration.value);
    const capabilities = definition.items(spec, "capabilities");
    for (capabilities) |capability| {
        const id = definition.text(capability, "id");
        if (std.mem.eql(u8, id, choice)) return id;
    }
    const realisations = definition.items(spec, "realisations");
    for (realisations) |realisation| {
        if (!std.mem.eql(u8, definition.text(realisation, "id"), choice)) continue;
        const parent_cap = definition.text(realisation, "capability");
        for (capabilities) |capability| {
            const id = definition.text(capability, "id");
            if (std.mem.eql(u8, id, parent_cap)) return id;
        }
    }
    return null;
}

/// Confidence/validity gate applied to the model's top decision for starter
/// capabilities. Null means the caller must fall back to the deterministic
/// classifier.
pub fn acceptedCapability(decision: classification.Decision) ?request_plan.Capability {
    if (decision.confidence < confidence_threshold) return null;
    return mapChoice(decision.choice);
}

/// Confidence/validity gate applied to the model's top decision against any
/// live workspace declaration (starter + promoted company capabilities).
pub fn acceptedSelection(declaration: definition.Declaration, decision: classification.Decision) ?Selection {
    if (decision.confidence < confidence_threshold) return null;
    const capability_id = mapChoiceInDeclaration(declaration, decision.choice) orelse return null;
    return .{
        .capability_id = capability_id,
        .builtin = mapChoice(capability_id),
        .confidence = decision.confidence,
    };
}

const TokenSpan = struct { start: u16, len: u8 };

const PromptTokens = struct {
    spans: [max_prompt_tokens]TokenSpan = undefined,
    count: usize = 0,
    buf: [max_prompt_token_buf]u8 = undefined,
    buf_len: usize = 0,

    fn slice(self: *const PromptTokens, index: usize) []const u8 {
        const span = self.spans[index];
        return self.buf[span.start .. span.start + span.len];
    }

    fn contains(self: *const PromptTokens, token: []const u8) bool {
        for (0..self.count) |i| {
            if (std.mem.eql(u8, self.slice(i), token)) return true;
        }
        return false;
    }
};

fn isStopWord(lower_token: []const u8) bool {
    for (stop_words) |word| {
        if (std.mem.eql(u8, lower_token, word)) return true;
    }
    return false;
}

fn tokenizePrompt(prompt: []const u8) PromptTokens {
    var result: PromptTokens = .{};
    var start: ?usize = null;
    for (prompt, 0..) |byte, idx| {
        if (std.ascii.isAlphanumeric(byte)) {
            if (start == null) start = idx;
            continue;
        }
        if (start) |s| {
            appendPromptToken(&result, prompt[s..idx]);
            start = null;
            if (result.count == max_prompt_tokens) return result;
        }
    }
    if (start) |s| appendPromptToken(&result, prompt[s..]);
    return result;
}

fn appendPromptToken(tokens: *PromptTokens, raw: []const u8) void {
    if (raw.len < 3 or tokens.count >= max_prompt_tokens) return;
    const tok_len = @min(raw.len, max_prompt_token_bytes);
    if (tokens.buf_len + tok_len > max_prompt_token_buf) return;
    var scratch: [max_prompt_token_bytes]u8 = undefined;
    for (raw[0..tok_len], 0..) |byte, i| {
        scratch[i] = std.ascii.toLower(byte);
    }
    const lower = scratch[0..tok_len];
    if (isStopWord(lower)) return;
    if (tokens.contains(lower)) return;
    const dst_start = tokens.buf_len;
    @memcpy(tokens.buf[dst_start .. dst_start + tok_len], lower);
    tokens.buf_len += tok_len;
    tokens.spans[tokens.count] = .{ .start = @intCast(dst_start), .len = @intCast(tok_len) };
    tokens.count += 1;
}

fn commonPrefixLenIgnoreCase(a: []const u8, b: []const u8) usize {
    const limit = @min(a.len, b.len);
    var i: usize = 0;
    while (i < limit) : (i += 1) {
        if (std.ascii.toLower(a[i]) != std.ascii.toLower(b[i])) break;
    }
    return i;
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

fn matchFieldToken(field_tok: []const u8, prompt_token: []const u8, exact_weight: u32, stem_weight: u32) u32 {
    if (field_tok.len < 3) return 0;
    if (std.ascii.eqlIgnoreCase(field_tok, prompt_token)) return exact_weight;
    if (field_tok.len >= prompt_token.len and std.ascii.startsWithIgnoreCase(field_tok, prompt_token)) return stem_weight;
    if (prompt_token.len >= field_tok.len and std.ascii.startsWithIgnoreCase(prompt_token, field_tok)) return stem_weight;
    if (field_tok.len >= 5 and prompt_token.len >= 5 and commonPrefixLenIgnoreCase(field_tok, prompt_token) >= 5) return stem_weight;
    if (prompt_token.len >= 4 and containsIgnoreCase(field_tok, prompt_token)) return stem_weight;
    if (field_tok.len >= 4 and containsIgnoreCase(prompt_token, field_tok)) return stem_weight;
    return 0;
}

fn scoreField(field_text: []const u8, prompt_token: []const u8, exact_weight: u32, stem_weight: u32) u32 {
    if (field_text.len == 0) return 0;
    var best: u32 = 0;
    var start: ?usize = null;
    for (field_text, 0..) |byte, idx| {
        if (std.ascii.isAlphanumeric(byte)) {
            if (start == null) start = idx;
            continue;
        }
        if (start) |s| {
            const hit = matchFieldToken(field_text[s..idx], prompt_token, exact_weight, stem_weight);
            if (hit > best) {
                best = hit;
                if (best == exact_weight) return best;
            }
            start = null;
        }
    }
    if (start) |s| {
        const hit = matchFieldToken(field_text[s..], prompt_token, exact_weight, stem_weight);
        if (hit > best) best = hit;
    }
    return best;
}

/// Format a clean single-line summary capped at `MAX_DESCRIPTION_CHARS` (140)
/// bytes, collapsing newlines and repeated whitespace so full playbooks or
/// rubrics never bloat the decision model prompt. Caller owns the returned slice.
pub fn summarizeOneLine(alloc: std.mem.Allocator, name: []const u8, description: []const u8) ![]u8 {
    var clean: std.ArrayList(u8) = .empty;
    defer clean.deinit(alloc);

    const trimmed_name = std.mem.trim(u8, name, " \t\r\n");
    const trimmed_desc = std.mem.trim(u8, description, " \t\r\n");

    const appendNormalized = struct {
        fn run(a: std.mem.Allocator, out: *std.ArrayList(u8), src: []const u8) !void {
            var pending_space = false;
            var wrote_any = false;
            for (src) |byte| {
                const is_ws = byte == ' ' or byte == '\t' or byte == '\r' or byte == '\n';
                if (is_ws) {
                    if (wrote_any) pending_space = true;
                    continue;
                }
                if (pending_space) {
                    try out.append(a, ' ');
                    pending_space = false;
                }
                try out.append(a, byte);
                wrote_any = true;
            }
        }
    }.run;

    if (trimmed_name.len > 0 and trimmed_desc.len > 0) {
        try appendNormalized(alloc, &clean, trimmed_name);
        try clean.appendSlice(alloc, ": ");
        try appendNormalized(alloc, &clean, trimmed_desc);
    } else if (trimmed_name.len > 0) {
        try appendNormalized(alloc, &clean, trimmed_name);
    } else if (trimmed_desc.len > 0) {
        try appendNormalized(alloc, &clean, trimmed_desc);
    }

    if (clean.items.len <= MAX_DESCRIPTION_CHARS) {
        return clean.toOwnedSlice(alloc);
    }

    const ellipsis = "...";
    var cut: usize = MAX_DESCRIPTION_CHARS - ellipsis.len;
    // Back up off UTF-8 continuation bytes so the prefix stays valid UTF-8.
    while (cut > 0 and (clean.items[cut] & 0xC0) == 0x80) {
        cut -= 1;
    }
    // Prefer a clean word boundary when one is nearby.
    const word_floor = cut -| 16;
    if (std.mem.findScalarLast(u8, clean.items[word_floor..cut], ' ')) |rel_space| {
        if (word_floor + rel_space > 0) cut = word_floor + rel_space;
    }
    while (cut > 0 and clean.items[cut - 1] == ' ') cut -= 1;

    var truncated = try alloc.alloc(u8, cut + ellipsis.len);
    @memcpy(truncated[0..cut], clean.items[0..cut]);
    @memcpy(truncated[cut..], ellipsis);
    return truncated;
}

const RealisationMeta = struct {
    id: []const u8,
    name: []const u8,
};

const ScoredCapability = struct {
    id: []const u8,
    name: []const u8,
    description: []const u8,
    score: u32,
};

/// Fast, deterministic lexical pre-filter over all declared capabilities in
/// `declaration`. Scores every non-starter capability against its `id`, `name`,
/// `description`, and declared `realisations`, keeps at most
/// `MAX_DYNAMIC_CANDIDATES` (12) highest-scoring dynamic capabilities (ordered
/// by score descending, stable tie-break by ID ascending), and appends the core
/// starter baselines (`general_task`, `coding_task`, `job_application`) so the
/// result is hard-capped at `<= 15` total candidates with clean 1-line `<= 140`
/// byte summaries. Caller owns the returned slice and `summary` strings.
pub fn prefilterCandidates(
    alloc: std.mem.Allocator,
    declaration: definition.Declaration,
    prompt: []const u8,
) ![]Candidate {
    const spec = definition.spec(declaration.value);
    const capabilities = definition.items(spec, "capabilities");
    const realisations = definition.items(spec, "realisations");

    const prompt_tokens = tokenizePrompt(prompt);

    // Index declared realisations by parent capability ID for O(1) lookup even
    // across catalogs with thousands of promoted contracts.
    var realisations_by_cap: std.StringHashMapUnmanaged(std.ArrayList(RealisationMeta)) = .empty;
    defer {
        var it = realisations_by_cap.valueIterator();
        while (it.next()) |list| list.deinit(alloc);
        realisations_by_cap.deinit(alloc);
    }
    for (realisations) |realisation| {
        const cap_id = definition.text(realisation, "capability");
        if (cap_id.len == 0) continue;
        const gop = try realisations_by_cap.getOrPut(alloc, cap_id);
        if (!gop.found_existing) gop.value_ptr.* = .empty;
        try gop.value_ptr.append(alloc, .{
            .id = definition.text(realisation, "id"),
            .name = definition.text(realisation, "name"),
        });
    }

    var dynamic: std.ArrayList(ScoredCapability) = .empty;
    defer dynamic.deinit(alloc);

    var starters: [starter_ids.len]?ScoredCapability = .{ null, null, null };

    for (capabilities) |capability| {
        const id = definition.text(capability, "id");
        if (id.len == 0) continue;
        const name = definition.text(capability, "name");
        const outcome = std.mem.trim(u8, definition.text(capability, "outcome"), " \t\r\n");
        const description = if (outcome.len > 0) outcome else definition.text(capability, "description");

        var starter_slot: ?usize = null;
        for (starter_ids, 0..) |starter_id, idx| {
            if (std.mem.eql(u8, id, starter_id)) {
                starter_slot = idx;
                break;
            }
        }
        if (starter_slot) |slot| {
            starters[slot] = .{ .id = id, .name = name, .description = description, .score = 0 };
            continue;
        }

        var score: u32 = 0;
        if (prompt_tokens.count > 0) {
            const declared_refs = definition.items(capability, "realisations");
            const meta_list = realisations_by_cap.get(id);

            for (0..prompt_tokens.count) |t_idx| {
                const pt = prompt_tokens.slice(t_idx);
                score += scoreField(id, pt, 12, 6);
                score += scoreField(name, pt, 10, 5);

                var real_best: u32 = 0;
                for (declared_refs) |ref| {
                    if (ref != .string) continue;
                    const hit = scoreField(ref.string, pt, 8, 4);
                    if (hit > real_best) real_best = hit;
                }
                if (meta_list) |list| {
                    for (list.items) |meta| {
                        const id_hit = scoreField(meta.id, pt, 8, 4);
                        if (id_hit > real_best) real_best = id_hit;
                        const name_hit = scoreField(meta.name, pt, 8, 4);
                        if (name_hit > real_best) real_best = name_hit;
                    }
                }
                score += real_best;
                score += scoreField(description, pt, 5, 2);
            }
        }

        try dynamic.append(alloc, .{
            .id = id,
            .name = name,
            .description = description,
            .score = score,
        });
    }

    sort_utils.sort(ScoredCapability, dynamic.items, {}, struct {
        fn less(_: void, a: ScoredCapability, b: ScoredCapability) bool {
            if (a.score != b.score) return a.score > b.score;
            return std.mem.lessThan(u8, a.id, b.id);
        }
    }.less);

    const keep_dynamic = @min(dynamic.items.len, MAX_DYNAMIC_CANDIDATES);

    var out: std.ArrayList(Candidate) = .empty;
    errdefer {
        for (out.items) |item| alloc.free(item.summary);
        out.deinit(alloc);
    }

    for (dynamic.items[0..keep_dynamic]) |item| {
        try out.append(alloc, .{
            .id = item.id,
            .name = item.name,
            .summary = try summarizeOneLine(alloc, item.name, item.description),
            .score = item.score,
            .is_starter = false,
        });
    }

    for (starters) |maybe_starter| {
        const item = maybe_starter orelse continue;
        try out.append(alloc, .{
            .id = item.id,
            .name = item.name,
            .summary = try summarizeOneLine(alloc, item.name, item.description),
            .score = 0,
            .is_starter = true,
        });
    }

    return out.toOwnedSlice(alloc);
}

/// Build one typed choice question over the pre-filtered top candidates
/// (<= 12 dynamic promoted capabilities + <= 3 starter baselines) plus the two
/// fallback options (`retrieval`, `no_contract`).
pub fn buildQuestionForPrompt(
    alloc: std.mem.Allocator,
    declaration: definition.Declaration,
    prompt: []const u8,
) !classification.Question {
    const candidates = try prefilterCandidates(alloc, declaration, prompt);
    defer alloc.free(candidates);

    var choices: std.ArrayList(classification.Choice) = .empty;
    errdefer choices.deinit(alloc);

    for (candidates) |candidate| {
        try choices.append(alloc, .{
            .label = candidate.id,
            .description = candidate.summary,
        });
    }
    for (candidate_options) |candidate| try choices.append(alloc, candidate);

    return .{
        .id = question_id,
        .instructions = instructions,
        .choices = try choices.toOwnedSlice(alloc),
        .required = true,
    };
}

/// Backwards-compatible wrapper building a question with an empty prompt.
pub fn buildQuestion(alloc: std.mem.Allocator, declaration: definition.Declaration) !classification.Question {
    return buildQuestionForPrompt(alloc, declaration, "");
}

/// Load the live workspace OmniForm declaration (`omniform/company.json` from
/// the bound Fossil workspace at `trunk`), falling back to `definition.seed`
/// only when no live workspace declaration is available.
pub fn loadLiveDeclaration(alloc: std.mem.Allocator) !definition.Declaration {
    if (comptime !builtin.target.cpu.arch.isWasm()) {
        const workspace = @import("fossil_workspace.zig");
        if (workspace.Manager.bound(alloc) catch null) |manager| {
            if (manager.loadDeclaration("trunk")) |live_decl| {
                return live_decl;
            } else |_| {}
        }
    }
    return definition.parse(alloc, definition.seed);
}

/// Ask the decision model once against an explicit OmniForm declaration (e.g.
/// loaded from `personal.fossil` `omniform/company.json`) and apply the
/// confidence/validity gate. Supports both starter and dynamically promoted
/// company capabilities.
pub fn selectWithDeclaration(
    alloc: std.mem.Allocator,
    declaration: definition.Declaration,
    prompt: []const u8,
    cancel: ?*std.atomic.Value(bool),
    trace: ?*Trace,
) !?Selection {
    if (!enabled()) return null;
    if (trace) |t| t.attempted = true;

    const question = try buildQuestionForPrompt(alloc, declaration, prompt);
    const request: classification.Request = .{ .state = .{ .string = prompt }, .questions = (&question)[0..1] };
    const selected_model = resolveModel(
        io.getenv("OMOS_CLASSIFIER_API"),
        io.getenv("OMOS_CLASSIFIER_URL"),
        io.getenv("OMOS_CLASSIFIER_MODEL"),
        io.getenv("OMOS_CONTRACT_SELECT_MODEL"),
    );
    const result = classification.executeWithModel(alloc, request, cancel, selected_model) catch return null;
    if (result.truncated) {
        if (trace) |t| t.fallback = true;
        return null;
    }
    var decision: ?classification.Decision = null;
    for (result.decisions) |d| {
        if (std.mem.eql(u8, d.question, question_id)) {
            decision = d;
            break;
        }
    }
    const top = decision orelse {
        if (trace) |t| t.fallback = true;
        return null;
    };
    const selection = acceptedSelection(declaration, top);
    if (trace) |t| {
        t.choice = top.choice;
        t.confidence = top.confidence;
        t.mapped = if (selection) |s| s.builtin else null;
        t.capability_id = if (selection) |s| s.capability_id else null;
        t.fallback = selection == null;
    }
    std.debug.print("[ollaya-contract-select] model={s} choice={s} confidence={d:.4} mapped={s}\n", .{
        selected_model,
        top.choice,
        top.confidence,
        if (selection) |sel| sel.capability_id else "fallback",
    });
    return selection;
}

/// Ask the decision model once using `declaration_override` when supplied, or
/// the live bound workspace declaration (`personal.fossil` `omniform/company.json`),
/// falling back to `definition.seed` only when no live declaration is present.
pub fn selectDynamic(
    alloc: std.mem.Allocator,
    declaration_override: ?definition.Declaration,
    prompt: []const u8,
    cancel: ?*std.atomic.Value(bool),
    trace: ?*Trace,
) !?Selection {
    if (!enabled()) return null;
    const declaration = declaration_override orelse try loadLiveDeclaration(alloc);
    return selectWithDeclaration(alloc, declaration, prompt, cancel, trace);
}

/// Ask the decision model once and apply the starter capability gate. Returns
/// null when disabled, on any transport/parse error, or when the top choice is
/// invalid, non-starter, or below the confidence threshold; the caller then
/// uses the deterministic classifier.
pub fn select(alloc: std.mem.Allocator, prompt: []const u8, cancel: ?*std.atomic.Value(bool), trace: ?*Trace) !?request_plan.Capability {
    const selection = try selectDynamic(alloc, null, prompt, cancel, trace) orelse return null;
    return selection.builtin;
}

const TestPromotedSpec = struct {
    id: []const u8,
    name: []const u8,
    description: []const u8,
    outcome: ?[]const u8 = null,
    realisation_id: []const u8,
};

fn buildTestDeclarationWithPromoted(
    alloc: std.mem.Allocator,
    extra_capabilities: []const TestPromotedSpec,
) !definition.Declaration {
    var value = (try std.json.parseFromSlice(std.json.Value, alloc, definition.seed, .{ .allocate = .alloc_always })).value;
    const spec_obj = value.object.getPtr("spec").?;
    const caps = spec_obj.object.getPtr("capabilities").?;
    const reals = spec_obj.object.getPtr("realisations").?;

    for (extra_capabilities) |extra| {
        var real_refs = std.json.Array.init(alloc);
        try real_refs.append(.{ .string = extra.realisation_id });

        var req_obj: std.json.ObjectMap = .empty;
        try req_obj.put(alloc, "id", .{ .string = "reasoning" });
        try req_obj.put(alloc, "primitiveFamily", .{ .string = "inference" });
        var reqs = std.json.Array.init(alloc);
        try reqs.append(.{ .object = req_obj });

        var cap_obj: std.json.ObjectMap = .empty;
        try cap_obj.put(alloc, "id", .{ .string = extra.id });
        try cap_obj.put(alloc, "name", .{ .string = extra.name });
        try cap_obj.put(alloc, "description", .{ .string = extra.description });
        if (extra.outcome) |outcome| {
            try cap_obj.put(alloc, "outcome", .{ .string = outcome });
        }
        try cap_obj.put(alloc, "requires", .{ .array = reqs });
        try cap_obj.put(alloc, "realisations", .{ .array = real_refs });
        try caps.array.append(.{ .object = cap_obj });

        var supplies = std.json.Array.init(alloc);
        try supplies.append(.{ .string = "reasoning" });
        var participant: std.json.ObjectMap = .empty;
        try participant.put(alloc, "resource", .{ .string = "configured_model" });
        try participant.put(alloc, "supplies", .{ .array = supplies });
        var participants = std.json.Array.init(alloc);
        try participants.append(.{ .object = participant });

        var real_obj: std.json.ObjectMap = .empty;
        try real_obj.put(alloc, "id", .{ .string = extra.realisation_id });
        try real_obj.put(alloc, "name", .{ .string = extra.name });
        try real_obj.put(alloc, "capability", .{ .string = extra.id });
        try real_obj.put(alloc, "participants", .{ .array = participants });
        try reals.array.append(.{ .object = real_obj });
    }

    return definition.parse(alloc, try definition.canonical(alloc, value));
}

test "ollaya gate accepts new value and legacy alias" {
    try std.testing.expect(!gateEnabled(null, null));
    try std.testing.expect(gateEnabled("ollaya", null));
    try std.testing.expect(!gateEnabled("1", null));
    try std.testing.expect(gateEnabled(null, "1"));
    try std.testing.expect(!gateEnabled(null, "ollaya"));
    try std.testing.expect(!gateEnabled("other", "1"));
}

test "ollaya resolveModel preserves winnow default on systemone and honors openai models" {
    try std.testing.expectEqualStrings("winnow:e4b", resolveModel(null, "http://127.0.0.1:11435", null, null));
    try std.testing.expectEqualStrings("winnow:e4b", resolveModel("systemone", "http://127.0.0.1:11435", "laya:en", null));
    try std.testing.expectEqualStrings("winnow:e4b", resolveModel(null, "http://127.0.0.1:11435", "laya:en", null));
    try std.testing.expectEqualStrings("winnow:8b", resolveModel(null, "http://127.0.0.1:11435", "winnow:8b", null));
    try std.testing.expectEqualStrings("qwen3.5:4b", resolveModel(null, "http://127.0.0.1:11434", "qwen3.5:4b", null));
    try std.testing.expectEqualStrings("arch-router:1.5b", resolveModel("openai", "http://127.0.0.1:8000/v1/chat/completions", "arch-router:1.5b", null));
    try std.testing.expectEqualStrings("gemma4:e4b", resolveModel(null, "http://127.0.0.1:11434/v1/chat/completions", "gemma4:e4b", null));
    try std.testing.expectEqualStrings("nemotron-nano:4b", resolveModel(null, "http://127.0.0.1:11434", "laya:en", "nemotron-nano:4b"));
}

test "ollaya mapChoice maps declared capabilities and realisations" {
    try std.testing.expectEqual(request_plan.Capability.general_task, mapChoice("general_task").?);
    try std.testing.expectEqual(request_plan.Capability.general_task, mapChoice("general_task_native").?);
    try std.testing.expectEqual(request_plan.Capability.coding_task, mapChoice("coding_task").?);
    try std.testing.expectEqual(request_plan.Capability.coding_task, mapChoice("coding_task_native").?);
    try std.testing.expectEqual(request_plan.Capability.job_application, mapChoice("job_application").?);
    try std.testing.expectEqual(request_plan.Capability.job_application, mapChoice("job_application_browser").?);
    inline for (.{ "retrieval", "no_contract", "invented", "" }) |label| {
        try std.testing.expect(mapChoice(label) == null);
    }
}

test "ollaya acceptedCapability applies confidence threshold and falls back" {
    try std.testing.expectEqual(
        request_plan.Capability.general_task,
        acceptedCapability(.{ .question = question_id, .choice = "general_task", .confidence = 0.9451, .probabilities = &.{} }).?,
    );
    try std.testing.expectEqual(
        request_plan.Capability.job_application,
        acceptedCapability(.{ .question = question_id, .choice = "job_application", .confidence = 0.9451, .probabilities = &.{} }).?,
    );
    try std.testing.expect(acceptedCapability(.{ .question = question_id, .choice = "coding_task", .confidence = 0.49, .probabilities = &.{} }) == null);
    try std.testing.expect(acceptedCapability(.{ .question = question_id, .choice = "retrieval", .confidence = 0.9451, .probabilities = &.{} }) == null);
    try std.testing.expectEqual(
        request_plan.Capability.coding_task,
        acceptedCapability(.{ .question = question_id, .choice = "coding_task_native", .confidence = 0.9471, .probabilities = &.{} }).?,
    );
    try std.testing.expectEqual(
        request_plan.Capability.job_application,
        acceptedCapability(.{ .question = question_id, .choice = "job_application_browser", .confidence = 0.9471, .probabilities = &.{} }).?,
    );
}

test "ollaya buildQuestion offers starter capabilities and fallback candidates with concise summaries" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();
    const declaration = try definition.parse(alloc, definition.seed);
    const q = try buildQuestion(alloc, declaration);
    try std.testing.expectEqualStrings("Which capability best fits this request?", q.instructions);
    try std.testing.expectEqual(@as(usize, 5), q.choices.len);
    var names = std.StringHashMap(void).init(alloc);
    defer names.deinit();
    for (q.choices) |choice| {
        try names.put(choice.label, {});
        try std.testing.expect(choice.description.len > 0);
        try std.testing.expect(choice.description.len <= MAX_DESCRIPTION_CHARS);
        try std.testing.expect(std.mem.findScalar(u8, choice.description, '\n') == null);
    }
    inline for (.{ "general_task", "coding_task", "job_application", "retrieval", "no_contract" }) |label| {
        try std.testing.expect(names.contains(label));
    }
}

test "ollaya prefilterCandidates enforces Top-12 dynamic cap, deterministic order, and 140-char summaries" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();

    // Build a declaration with 40 promoted company capabilities (plus 3 starter baselines = 43 total).
    var extras: std.ArrayList(TestPromotedSpec) = .empty;
    for (0..38) |i| {
        try extras.append(alloc, .{
            .id = try alloc.print("generic_workflow_{d:0>2}", .{i}),
            .name = try alloc.print("Generic Workflow {d:0>2}", .{i}),
            .description = "Routine internal administrative operations workflow with multi-line\nverbose details that should never bloat the decision model prompt because full rubrics and playbooks stay in SKILL.md files and must be cleanly truncated at 140 bytes.",
            .realisation_id = try alloc.print("generic_workflow_{d:0>2}_v1", .{i}),
        });
    }
    try extras.append(alloc, .{
        .id = "commercial_contract_review",
        .name = "Commercial Contract Review",
        .description = "Analyse supplier agreements, indemnity caps, liability exclusions, and termination clauses.\nSecond line with extra notes.",
        .realisation_id = "commercial_contract_review_advisory",
    });
    try extras.append(alloc, .{
        .id = "vendor_indemnity_audit",
        .name = "Vendor Indemnity Audit",
        .description = "Audit indemnity clauses across commercial vendor contracts.",
        .realisation_id = "vendor_indemnity_audit_v1",
    });

    const decl = try buildTestDeclarationWithPromoted(alloc, extras.items);
    const prompt = "Please review our supplier commercial contract indemnity clauses and liability caps.";
    const candidates = try prefilterCandidates(alloc, decl, prompt);

    // Hard cap: <= 12 dynamic + 3 starter = 15 total.
    try std.testing.expectEqual(@as(usize, MAX_DYNAMIC_CANDIDATES + 3), candidates.len);

    // Top two must be the matching promoted capabilities, highest score first.
    try std.testing.expectEqualStrings("commercial_contract_review", candidates[0].id);
    try std.testing.expect(candidates[0].score > candidates[1].score);
    try std.testing.expectEqualStrings("vendor_indemnity_audit", candidates[1].id);
    try std.testing.expect(candidates[1].score > candidates[2].score);

    // Tie-broken deterministic ordering for zero-score filler entries.
    try std.testing.expectEqualStrings("generic_workflow_00", candidates[2].id);
    try std.testing.expectEqualStrings("generic_workflow_09", candidates[11].id);

    // Starter baselines always preserved at the tail.
    try std.testing.expectEqualStrings("general_task", candidates[12].id);
    try std.testing.expect(candidates[12].is_starter);
    try std.testing.expectEqualStrings("coding_task", candidates[13].id);
    try std.testing.expect(candidates[13].is_starter);
    try std.testing.expectEqualStrings("job_application", candidates[14].id);
    try std.testing.expect(candidates[14].is_starter);

    // Every summary is single-line and <= 140 bytes.
    for (candidates) |candidate| {
        try std.testing.expect(candidate.summary.len <= MAX_DESCRIPTION_CHARS);
        try std.testing.expect(std.mem.findScalar(u8, candidate.summary, '\n') == null);
        try std.testing.expect(std.mem.findScalar(u8, candidate.summary, '\r') == null);
    }

    // Dynamic choice mapping accepts both promoted capability ID and its realisation ID.
    const sel_by_cap = acceptedSelection(decl, .{
        .question = question_id,
        .choice = "commercial_contract_review",
        .confidence = 0.91,
        .probabilities = &.{},
    }).?;
    try std.testing.expectEqualStrings("commercial_contract_review", sel_by_cap.capability_id);
    try std.testing.expect(sel_by_cap.builtin == null);

    const sel_by_real = acceptedSelection(decl, .{
        .question = question_id,
        .choice = "commercial_contract_review_advisory",
        .confidence = 0.88,
        .probabilities = &.{},
    }).?;
    try std.testing.expectEqualStrings("commercial_contract_review", sel_by_real.capability_id);

    // Question built for the prompt respects <= 17 choices (15 capabilities + 2 fallback options).
    const q = try buildQuestionForPrompt(alloc, decl, prompt);
    try std.testing.expectEqual(@as(usize, MAX_DYNAMIC_CANDIDATES + 3 + 2), q.choices.len);
    try classification.validate(.{ .state = .{ .string = prompt }, .questions = (&q)[0..1] });
}

test "ollaya prefilterCandidates prefers capability outcome over description in scoring and summaries" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();

    const extras = [_]TestPromotedSpec{
        .{
            .id = "tribunal_assessment",
            .name = "Tribunal Assessment",
            .description = "Author a generic markdown playbook at skills/tribunal/SKILL.md.",
            .outcome = "Assess unfair dismissal claims, limitation deadlines, and ACAS conciliation certificates.",
            .realisation_id = "tribunal_assessment_skill",
        },
        .{
            .id = "legacy_notes",
            .name = "Legacy Notes",
            .description = "Summarize routine meeting notes.",
            .realisation_id = "legacy_notes_skill",
        },
    };

    const decl = try buildTestDeclarationWithPromoted(alloc, &extras);
    const candidates = try prefilterCandidates(alloc, decl, "Check unfair dismissal limitation deadline and ACAS certificate.");

    try std.testing.expectEqualStrings("tribunal_assessment", candidates[0].id);
    try std.testing.expect(candidates[0].score > candidates[1].score);
    try std.testing.expect(std.mem.find(u8, candidates[0].summary, "unfair dismissal") != null);
    try std.testing.expect(std.mem.find(u8, candidates[0].summary, "skills/tribunal") == null);
    try std.testing.expect(candidates[0].summary.len <= MAX_DESCRIPTION_CHARS);

    // Fallback to description when outcome is absent.
    try std.testing.expectEqualStrings("legacy_notes", candidates[1].id);
    try std.testing.expect(std.mem.find(u8, candidates[1].summary, "Summarize routine meeting notes.") != null);
}
