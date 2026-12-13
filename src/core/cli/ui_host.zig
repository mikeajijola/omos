//! Long-lived stdio transport for the existing native session runtime.
//! Public delivery journals are operational profile state, not company facts.
const std = @import("std");
const io = @import("../shared/io.zig");
const records = @import("../shared/record_json.zig");
const workspace = @import("../workspace/fossil_workspace.zig");
const interaction = @import("../workspace/ui_session.zig");
const schedule_worker = @import("../workspace/schedule_worker.zig");
const scheduling = @import("../workspace/scheduling.zig");
const background = @import("../workspace/background_contract.zig");
const background_dispatch = @import("../workspace/background_dispatch.zig");
const channels = @import("../workspace/contract_channels.zig");
const background_control = @import("../workspace/background_control.zig");
const trust_tier = @import("../permissions/trust_tier.zig");
const version = "omos.ui-host/v1";
const host_capabilities = &[_][]const u8{ "schedule_series_v1", "contract_channels_v1", "trust_tiers_v1", "quarantined_reader_v1" };
const alloc = std.heap.c_allocator;
pub const max_turn_journal_bytes: u64 = 16 * 1024 * 1024;
const journal_terminal_reserve_bytes: u64 = 4096;

pub const Runner = struct {
    context: *anyopaque,
    prompt: *const fn (*anyopaque, []const [:0]const u8, *interaction.Host) anyerror!u8,
    snapshot: *const fn (*anyopaque, std.mem.Allocator, []const [:0]const u8) anyerror![]const u8,
};

const TurnJournal = struct {
    file: std.Io.File,
    position: u64 = 0,
    cursor: usize = 0,
    max_bytes: u64 = max_turn_journal_bytes,
    truncated: bool = false,

    fn isTerminalEventKind(kind: []const u8) bool {
        return std.mem.eql(u8, kind, "turn_end") or
            std.mem.eql(u8, kind, "error") or
            std.mem.eql(u8, kind, "background_outcome");
    }

    fn writeLine(self: *TurnJournal, line: []const u8) !void {
        var buffer: [4096]u8 = undefined;
        var writer = self.file.writer(io.getIo(), &buffer);
        writer.pos = self.position;
        try writer.interface.writeAll(line);
        try writer.interface.writeByte('\n');
        try writer.interface.flush();
        try self.file.sync(io.getIo());
        self.position += line.len + 1;
        self.cursor += 1;
    }

    /// Appends one NDJSON event while enforcing `max_bytes`. Returns the owned
    /// serialized line written (caller frees), or null when dropped after cap.
    fn append(
        self: *TurnJournal,
        line_alloc: std.mem.Allocator,
        turn_id: []const u8,
        kind: []const u8,
        event_value: std.json.Value,
    ) !?[]u8 {
        const terminal = isTerminalEventKind(kind);
        if (self.truncated and !terminal) return null;

        const line = try std.json.Stringify.valueAlloc(line_alloc, .{
            .version = version,
            .type = "event",
            .turn = turn_id,
            .cursor = self.cursor + 1,
            .timestamp_ms = io.milliTimestamp(),
            .data = event_value,
        }, .{});
        errdefer line_alloc.free(line);

        const needed: u64 = @as(u64, line.len) + 1;
        if (terminal) {
            if (self.position + needed <= self.max_bytes) {
                try self.writeLine(line);
                return line;
            }
            line_alloc.free(line);
            return null;
        }

        const reserve: u64 = @min(journal_terminal_reserve_bytes, self.max_bytes / 4);
        const soft_limit: u64 = self.max_bytes -| reserve;
        if (self.position + needed <= soft_limit) {
            try self.writeLine(line);
            return line;
        }

        line_alloc.free(line);
        self.truncated = true;
        const notice = try std.json.Stringify.valueAlloc(line_alloc, .{
            .version = version,
            .type = "event",
            .turn = turn_id,
            .cursor = self.cursor + 1,
            .timestamp_ms = io.milliTimestamp(),
            .data = .{
                .type = "notice",
                .code = "journal_truncated",
                .text = "Turn event journal reached its byte cap; further verbose events omitted.",
                .max_bytes = self.max_bytes,
            },
        }, .{});
        errdefer line_alloc.free(notice);
        const notice_needed: u64 = @as(u64, notice.len) + 1;
        if (self.position + notice_needed <= self.max_bytes) {
            try self.writeLine(notice);
            return notice;
        }
        line_alloc.free(notice);
        return null;
    }
};

const Job = struct {
    server: *Server,
    id: []const u8,
    request_hash: []const u8,
    args: []const [:0]const u8,
    ui: interaction.Host,
    finished: std.atomic.Value(bool) = .init(false),
    exit_code: u8 = 0,
    error_code: ?[]const u8 = null,
    execution_lease: ?workspace.ExecutionLease = null,
    journal: TurnJournal,
    attention_seen: bool = false,
    channel_session: ?[]const u8 = null,
    trust_policy: trust_tier.Policy = .{},

    fn emit(raw: *anyopaque, data: []const u8) !void {
        const self: *Job = @ptrCast(@alignCast(raw));
        self.server.output_mutex.lockUncancelable(io.getIo());
        defer self.server.output_mutex.unlock(io.getIo());
        const parsed = try std.json.parseFromSlice(std.json.Value, alloc, data, .{});
        defer parsed.deinit();
        const model = @import("../workspace/definition.zig");
        const kind = model.text(parsed.value, "type");
        if (std.mem.eql(u8, kind, "result")) {
            if (model.field(parsed.value, "data")) |result| {
                const code = model.text(result, "error");
                if (code.len > 0) self.error_code = try alloc.dupe(u8, code);
            }
        }
        const emitted_line = try self.journal.append(alloc, self.id, kind, parsed.value);
        defer if (emitted_line) |line| alloc.free(line);
        if (std.mem.eql(u8, kind, "session")) {
            const session = model.text(parsed.value, "session_id");
            if (!safeSessionId(session)) return error.InvalidSessionId;
            if (std.mem.startsWith(u8, self.id, "command-") and self.channel_session == null) self.channel_session = try alloc.dupe(u8, session);
            const digest = try workspace.hash(alloc, session);
            defer alloc.free(digest);
            const index_path = try alloc.print("{s}/session-{s}.json", .{ self.server.journal_dir, digest });
            defer alloc.free(index_path);
            const index_bytes = try std.json.Stringify.valueAlloc(alloc, .{ .turn = self.id }, .{});
            defer alloc.free(index_bytes);
            try io.writeFileAtomic(alloc, index_path, index_bytes);
        }
        if (emitted_line) |line| try output(line);
        const attention = std.mem.eql(u8, kind, "input_required") or std.mem.eql(u8, kind, "input_resolved");
        if (attention or (self.attention_seen and std.mem.eql(u8, kind, "turn_end"))) {
            self.attention_seen = true;
            var saved = self.trust_policy.allowsPersonalFossil();
            for (self.args) |arg| if (std.mem.eql(u8, arg, "--no-save")) {
                saved = false;
            };
            if (saved) {
                var arena = std.heap.ArenaAllocator.init(std.heap.page_allocator);
                defer arena.deinit();
                if (workspace.Manager.bound(arena.allocator())) |bound| {
                    if (bound) |manager| manager.retainAttentionEvent(self.id, self.journal.cursor, parsed.value) catch {};
                } else |_| {}
            }
        }
    }

    fn run(self: *Job) void {
        defer self.finished.store(true, .release);
        self.perform();
    }

    fn perform(self: *Job) void {
        defer self.journal.file.unlock(io.getIo());
        defer if (self.execution_lease) |lease| {
            lease.release();
            self.execution_lease = null;
        };
        const exit = self.server.runner.prompt(self.server.runner.context, self.args, &self.ui) catch |err| blk: {
            self.error_code = alloc.dupe(u8, @errorName(err)) catch null;
            self.ui.emit(.{ .type = "error", .code = @errorName(err) }) catch {};
            break :blk @as(u8, 1);
        };
        if (self.trust_policy.allowsPersonalFossil()) if (self.channel_session) |session| {
            var arena = std.heap.ArenaAllocator.init(std.heap.page_allocator);
            defer arena.deinit();
            if (workspace.Manager.bound(arena.allocator())) |bound| {
                if (bound) |manager| channels.bindCommand(manager, self.id, session) catch |err| {
                    self.ui.emit(.{ .type = "channel_binding_pending", .code = @errorName(err), .command = self.id }) catch {};
                };
            } else |_| {}
        };
        self.exit_code = exit;
        self.ui.emit(.{ .type = "turn_end", .exit_code = exit }) catch {};
    }

    fn destroy(self: *Job) void {
        self.ui.deinit();
        self.journal.file.close(io.getIo());
        for (self.args) |arg| alloc.free(arg);
        alloc.free(self.args);
        alloc.free(self.id);
        alloc.free(self.request_hash);
        if (self.error_code) |code| alloc.free(code);
        if (self.channel_session) |session| alloc.free(session);
        if (self.ui.channel_context) |context| alloc.free(context);
        if (self.execution_lease) |lease| lease.release();
        alloc.destroy(self);
    }
};

const Server = struct {
    runner: Runner,
    state_mutex: std.Io.Mutex = .init,
    output_mutex: std.Io.Mutex = .init,
    job: ?*Job = null,
    thread: ?std.Thread = null,
    journal_dir: []const u8,
    repository: []const u8,
    workspace_id: []const u8,
    writer_queue: ?*workspace.WriterQueue = null,

    fn respond(self: *Server, id: []const u8, result: std.json.Value, err: ?[]const u8) !void {
        self.output_mutex.lockUncancelable(io.getIo());
        defer self.output_mutex.unlock(io.getIo());
        const bytes = try std.json.Stringify.valueAlloc(alloc, .{ .version = version, .type = "response", .id = id, .result = result, .err = err }, .{});
        defer alloc.free(bytes);
        try output(bytes);
    }

    fn reap(self: *Server) void {
        if (self.job) |job| if (job.finished.load(.acquire)) {
            if (self.thread) |thread| thread.join();
            job.destroy();
            self.job = null;
            self.thread = null;
        };
    }

    fn dispatch(self: *Server, arena: std.mem.Allocator, raw: []const u8) !void {
        self.state_mutex.lockUncancelable(io.getIo());
        defer self.state_mutex.unlock(io.getIo());
        const Request = struct { version: []const u8, id: []const u8, method: []const u8, params: std.json.Value = .null };
        const request = try records.decode(Request, arena, raw, .{});
        if (!std.mem.eql(u8, request.version, version) or !safeId(request.id)) return error.InvalidUiRequest;
        self.reap();
        const result = self.execute(arena, request.id, request.method, request.params) catch |err| {
            try self.respond(request.id, .null, @errorName(err));
            return;
        };
        try self.respond(request.id, result, null);
    }

    fn execute(self: *Server, arena: std.mem.Allocator, id: []const u8, method: []const u8, params: std.json.Value) !std.json.Value {
        // A profile binding change never retargets a running UI host.
        // Cancellation and public replay remain available for retained work.
        var bound_manager: ?workspace.Manager = null;
        if (!std.mem.eql(u8, method, "cancel") and !std.mem.eql(u8, method, "events") and !std.mem.eql(u8, method, "session.events")) {
            const bound = (workspace.Manager.bound(arena) catch |err| {
                // A busy refresh has not established a binding change. Keep
                // the existing invocation; fail only this inspection request.
                switch (err) {
                    error.WorkspaceBusy, error.Timeout, error.Cancelled => {},
                    else => if (self.job) |active| active.ui.stop(),
                }
                return err;
            }) orelse {
                if (self.job) |active| active.ui.stop();
                return error.WorkspaceBindingChanged;
            };
            if (!std.mem.eql(u8, bound.repository, self.repository) or !std.mem.eql(u8, bound.manifest.id, self.workspace_id)) {
                if (self.job) |active| active.ui.stop();
                return error.WorkspaceBindingChanged;
            }
            var queued = bound;
            queued.writer_queue = self.writer_queue;
            bound_manager = queued;
        }
        if (std.mem.eql(u8, method, "initialize")) return value(arena, .{ .version = version, .project = try io.realpathAlloc(arena, "."), .workspace = self.workspace_id, .active_turn = if (self.job) |job| job.id else null, .capabilities = host_capabilities });
        if (std.mem.eql(u8, method, "prompt") or std.mem.eql(u8, method, "coordinate")) {
            var coordinated = params;
            if (coordinated != .object) return error.InvalidPrompt;
            try coordinated.object.put(arena, "coordinator", .{ .bool = std.mem.eql(u8, method, "coordinate") });
            return self.start(arena, id, coordinated, null);
        }
        if (std.mem.eql(u8, method, "events")) return self.events(arena, params);
        if (std.mem.eql(u8, method, "session.events")) {
            const query = try std.json.parseFromValueLeaky(struct { session: []const u8, offset: u64 = 0 }, arena, params, .{});
            if (!safeSessionId(query.session)) return error.InvalidSessionId;
            const index_path = try arena.print("{s}/session-{s}.json", .{ self.journal_dir, try workspace.hash(arena, query.session) });
            var index_file = try std.Io.Dir.openFileAbsolute(io.getIo(), index_path, .{ .follow_symlinks = false });
            defer index_file.close(io.getIo());
            const index_bytes = try io.readFileToEnd(arena, &index_file, 4096);
            const index = try records.decode(struct { turn: []const u8 }, arena, index_bytes, .{});
            return self.events(arena, try value(arena, .{ .turn = index.turn, .offset = query.offset }));
        }
        if (std.mem.eql(u8, method, "cancel") or std.mem.eql(u8, method, "steer") or std.mem.eql(u8, method, "input") or std.mem.eql(u8, method, "validation")) {
            const Control = struct { turn: []const u8, text: []const u8 = "", request_id: usize = 0, approved: ?bool = null, answers: ?[]const []const u8 = null, receipt: ?std.json.Value = null };
            const control = try std.json.parseFromValueLeaky(Control, arena, params, .{});
            const job = self.job orelse return error.NoActiveTurn;
            if (!std.mem.eql(u8, control.turn, job.id)) return error.StaleTurn;
            if (std.mem.eql(u8, method, "cancel")) job.ui.stop() else if (std.mem.eql(u8, method, "steer")) try job.ui.steer(control.text) else if (std.mem.eql(u8, method, "validation")) try job.ui.validated(control.request_id, try std.json.Stringify.valueAlloc(arena, control.receipt orelse return error.MissingReceipt, .{})) else try job.ui.answer(control.request_id, control.approved, control.answers);
            if (std.mem.eql(u8, method, "input")) try job.ui.emit(.{ .type = "input_resolved", .request_id = control.request_id });
            return value(arena, .{ .accepted = true });
        }
        if (std.mem.eql(u8, method, "snapshot")) {
            const Query = struct { action: []const u8, id: ?[]const u8 = null, entity: ?[]const u8 = null, offset: usize = 0 };
            const query = try std.json.parseFromValueLeaky(Query, arena, params, .{});
            const args = try snapshotArgs(arena, query.action, query.id, query.entity, query.offset);
            return parse(arena, try self.runner.snapshot(self.runner.context, arena, args));
        }
        if (std.mem.eql(u8, method, "settings")) {
            const owner_settings = @import("../config/host_settings.zig");
            const request = try std.json.parseFromValueLeaky(owner_settings.Request, arena, params, .{});
            if (request.action != .read) if (self.job) |job| {
                if (!job.finished.load(.acquire)) return error.SettingsBusy;
            };
            return parse(arena, try owner_settings.execute(arena, request));
        }
        // Reuse this request's verified binding instead of reopening Fossil
        // under the same dispatch lock for every workspace RPC.
        const manager = bound_manager orelse blk: {
            var opened = (try workspace.Manager.bound(arena)) orelse return error.NoFossilWorkspace;
            opened.writer_queue = self.writer_queue;
            break :blk opened;
        };
        if (std.mem.eql(u8, method, "schedule.series")) return value(arena, try manager.scheduleSeriesSnapshot(try records.decode(@import("../workspace/schedule_series.zig").Request, arena, try std.json.Stringify.valueAlloc(arena, params, .{}), .{})));
        if (std.mem.eql(u8, method, "background")) return @import("../workspace/background_api.zig").execute(manager, try std.json.parseFromValueLeaky(@import("../workspace/background_api.zig").Request, arena, params, .{}));
        if (std.mem.eql(u8, method, "channel.dispatch")) {
            const query = try std.json.parseFromValueLeaky(struct { key: []const u8 }, arena, params, .{});
            const command = try channels.loadCommand(manager, query.key);
            if (command.state != .queued) return value(arena, command);
            const result = self.dispatchChannel(arena, manager, query.key, command) catch |err| {
                if (err == error.TurnInProgress or err == error.WorkspaceExecutionBusy or err == error.WorkspaceBusy) return value(arena, .{ .state = "queued", .message = "Your request is retained and waiting for the current planning turn to finish." });
                try channels.finishCommand(manager, query.key, null, @errorName(err));
                return value(arena, .{ .state = "blocked", .reason = @errorName(err), .message = "This request needs attention. Its work and evidence are retained." });
            };
            try channels.finishCommand(manager, query.key, result, null);
            return value(arena, .{ .state = "accepted", .result = result });
        }
        if (std.mem.eql(u8, method, "contracts")) return @import("../workspace/contract_channels.zig").execute(manager, try std.json.parseFromValueLeaky(@import("../workspace/contract_channels.zig").Request, arena, params, .{}), true);
        if (std.mem.eql(u8, method, "schedule")) {
            const request = try std.json.parseFromValueLeaky(scheduling.Request, arena, params, .{});
            if (request.action == .add or request.action == .move or request.action == .cancel) {
                if (request.revision == null) return error.WorkspaceRevisionRequired;
            }
            return value(arena, try manager.scheduleSnapshot(request));
        }
        if (std.mem.eql(u8, method, "profile.read")) return parse(arena, try manager.profilePhoto(false, null));
        if (std.mem.eql(u8, method, "profile.update")) {
            const photo = try records.decode(struct { content: ?[]const u8 }, arena, try std.json.Stringify.valueAlloc(arena, params, .{}), .{});
            return parse(arena, try manager.profilePhoto(true, photo.content));
        }
        if (std.mem.eql(u8, method, "workspace")) return parse(arena, try @import("../workspace/workspace_service.zig").execute(manager, try std.json.Stringify.valueAlloc(arena, params, .{}), false));
        if (std.mem.startsWith(u8, method, "ui.") or std.mem.eql(u8, method, "task.resume")) return parse(arena, try @import("../workspace/ui_artifact.zig").execute(manager, method, params));
        return error.UnsupportedUiMethod;
    }

    fn start(self: *Server, arena: std.mem.Allocator, id: []const u8, params: std.json.Value, scheduled: ?schedule_worker.Invocation) !std.json.Value {
        return self.startWithBackground(arena, id, params, scheduled, null);
    }

    fn dispatchChannel(self: *Server, arena: std.mem.Allocator, manager: workspace.Manager, key: []const u8, command: channels.Command) !std.json.Value {
        try channels.authorizeCommand(manager, key, command);
        if (command.background_request) |request| return @import("../workspace/background_api.zig").execute(manager, request);
        if (self.job) |active| if (!std.mem.eql(u8, active.id, key)) return error.TurnInProgress;
        // An existing journal is reconciled by start's request hash before any
        // session selection can mutate retained work after a restart.
        const journal_path = try arena.print("{s}/{s}.ndjson", .{ self.journal_dir, key });
        const previous = std.Io.Dir.openFileAbsolute(io.getIo(), journal_path, .{ .follow_symlinks = false }) catch |err| switch (err) {
            error.FileNotFound => null,
            else => return err,
        };
        defer if (previous) |file| file.close(io.getIo());
        if (previous == null) if (command.session) |session| {
            const task = try manager.loadTask(command.task orelse return error.MissingTaskId);
            _ = try manager.resumeTask(session, task.id, task.project_root);
        };
        return self.start(arena, key, try value(arena, .{ .coordinator = true, .text = command.text, .session = command.session }), null);
    }

    const Prompt = struct {
        coordinator: bool = false,
        text: []const u8 = "",
        session: ?[]const u8 = null,
        model: ?[]const u8 = null,
        effort: ?[]const u8 = null,
        continue_recovery: bool = false,
        images: []const []const u8 = &.{},
        trust_tier: ?[]const u8 = null,
        untrusted_mode: ?[]const u8 = null,
    };

    const PreparedPrompt = struct {
        policy: trust_tier.Policy,
        args: []const [:0]const u8,
    };

    fn preparePromptArgs(target_alloc: std.mem.Allocator, request: Prompt) !PreparedPrompt {
        if (request.text.len > 1024 * 1024 or !std.unicode.utf8ValidateSlice(request.text) or std.mem.findScalar(u8, request.text, 0) != null) return error.InvalidPrompt;
        const policy = try trust_tier.parsePolicy(request.trust_tier, request.untrusted_mode);
        var args: std.ArrayList([:0]const u8) = .empty;
        errdefer {
            for (args.items) |arg| target_alloc.free(arg);
            args.deinit(target_alloc);
        }
        for ([_][]const u8{ "--json", "--prompt-permissions" }) |arg| try args.append(target_alloc, try target_alloc.dupeSentinel(u8, arg, 0));
        if (policy.tier != .private) {
            try args.append(target_alloc, try target_alloc.dupeSentinel(u8, "--trust-tier", 0));
            try args.append(target_alloc, try target_alloc.dupeSentinel(u8, policy.tier.label(), 0));
            if (policy.tier == .untrusted) {
                try args.append(target_alloc, try target_alloc.dupeSentinel(u8, "--untrusted-mode", 0));
                try args.append(target_alloc, try target_alloc.dupeSentinel(u8, policy.untrusted_mode.label(), 0));
            }
        }
        if (request.session) |session| {
            if (!safeSessionId(session)) return error.InvalidSessionId;
            try args.append(target_alloc, try target_alloc.dupeSentinel(u8, "--resume-id", 0));
            try args.append(target_alloc, try target_alloc.dupeSentinel(u8, session, 0));
        }
        if (request.model) |model| {
            try args.append(target_alloc, try target_alloc.dupeSentinel(u8, "--model", 0));
            try args.append(target_alloc, try target_alloc.dupeSentinel(u8, model, 0));
        }
        if (request.effort) |effort| {
            try args.append(target_alloc, try target_alloc.dupeSentinel(u8, "--effort", 0));
            try args.append(target_alloc, try target_alloc.dupeSentinel(u8, effort, 0));
        }
        if (request.images.len > 5) return error.TooManyImages;
        for (request.images) |image| {
            // The local authenticated host resolves upload handles, never model text.
            if (!std.Io.Dir.path.isAbsolute(image)) return error.InvalidImagePath;
            try args.append(target_alloc, try target_alloc.dupeSentinel(u8, "--image", 0));
            try args.append(target_alloc, try target_alloc.dupeSentinel(u8, image, 0));
        }
        if (request.continue_recovery) try args.append(target_alloc, try target_alloc.dupeSentinel(u8, "--continue-recovery", 0)) else {
            try args.append(target_alloc, try target_alloc.dupeSentinel(u8, "--", 0));
            try args.append(target_alloc, try target_alloc.dupeSentinel(u8, request.text, 0));
        }
        return .{
            .policy = policy,
            .args = try args.toOwnedSlice(target_alloc),
        };
    }

    fn startWithBackground(self: *Server, arena: std.mem.Allocator, id: []const u8, params: std.json.Value, scheduled: ?schedule_worker.Invocation, background_run: ?*BackgroundRun) !std.json.Value {
        const request = try std.json.parseFromValueLeaky(Prompt, arena, params, .{});
        const prepared = try preparePromptArgs(alloc, request);
        const policy = prepared.policy;
        const owned_args = prepared.args;
        errdefer {
            for (owned_args) |arg| alloc.free(arg);
            alloc.free(owned_args);
        }
        const request_hash = try workspace.hash(arena, try std.json.Stringify.valueAlloc(arena, request, .{}));
        if (self.job) |active| {
            if (!std.mem.eql(u8, active.id, id)) return error.TurnInProgress;
            if (!std.mem.eql(u8, active.request_hash, request_hash)) return error.TurnIdConflict;
            for (owned_args) |arg| alloc.free(arg);
            alloc.free(owned_args);
            return value(arena, .{ .turn = id, .already_accepted = true });
        }
        const path = try arena.print("{s}/{s}.ndjson", .{ self.journal_dir, id });
        const journal = std.Io.Dir.createFileAbsolute(io.getIo(), path, .{ .exclusive = true, .permissions = .fromMode(0o600) }) catch |err| switch (err) {
            error.PathAlreadyExists => {
                var previous = try std.Io.Dir.openFileAbsolute(io.getIo(), path, .{ .follow_symlinks = false });
                defer previous.close(io.getIo());
                var buffer: [4096]u8 = undefined;
                var reader = previous.reader(io.getIo(), &buffer);
                const first = try reader.interface.takeDelimiter('\n') orelse return error.TurnAcceptanceUncertain;
                const entry = try parse(arena, first);
                const data = @import("../workspace/definition.zig").field(entry, "data") orelse return error.TurnAcceptanceUncertain;
                if (!std.mem.eql(u8, @import("../workspace/definition.zig").text(data, "request_hash"), request_hash)) return error.TurnIdConflict;
                for (owned_args) |arg| alloc.free(arg);
                alloc.free(owned_args);
                return value(arena, .{ .turn = id, .already_accepted = true });
            },
            else => return err,
        };
        errdefer {
            journal.close(io.getIo());
            std.Io.Dir.deleteFileAbsolute(io.getIo(), path) catch {};
        }
        try journal.lock(io.getIo(), .exclusive);
        const owned_id = try alloc.dupe(u8, id);
        errdefer alloc.free(owned_id);
        const owned_hash = try alloc.dupe(u8, request_hash);
        errdefer alloc.free(owned_hash);
        const acknowledgement = try value(arena, .{ .turn = id, .already_accepted = false });
        const execution_lease: ?workspace.ExecutionLease = if (scheduled == null and policy.allowsPersonalFossil()) blk: {
            var manager = (try workspace.Manager.bound(arena)) orelse return error.NoFossilWorkspace;
            manager.writer_queue = self.writer_queue;
            break :blk (try manager.trySessionExecutionLease(request.session orelse id)) orelse return error.WorkspaceExecutionBusy;
        } else null;
        errdefer if (execution_lease) |lease| lease.release();
        const job = try alloc.create(Job);
        errdefer alloc.destroy(job);
        job.* = .{ .server = self, .id = owned_id, .request_hash = owned_hash, .args = owned_args, .ui = .{ .context = job, .emit_fn = Job.emit, .coordinator_mode = policy.allowsPersonalFossil() and request.coordinator and background_run == null and scheduled == null and !std.mem.eql(u8, io.getenv("OMOS_COORDINATOR") orelse "", "0"), .execution_lease_held = execution_lease != null }, .journal = .{ .file = journal }, .execution_lease = execution_lease, .trust_policy = policy };
        if (policy.allowsPersonalFossil() and std.mem.startsWith(u8, id, "command-")) {
            const manager = (try workspace.Manager.bound(arena)) orelse return error.NoFossilWorkspace;
            const command = try channels.loadCommand(manager, id);
            job.ui.channel_context = try std.json.Stringify.valueAlloc(alloc, command.recent_context, .{});
        }
        if (scheduled) |invocation| {
            job.ui.project_root = invocation.task.project_root;
            job.ui.execution_lease_held = true;
            job.ui.contract_selected = true;
        }
        if (background_run) |run_context| {
            const task = try run_context.manager.loadTask(run_context.entry.task);
            job.ui.project_root = task.project_root;
            job.ui.background_authority = &run_context.authority;
            job.ui.session_binding_ctx = run_context;
            job.ui.session_binding_fn = BackgroundRun.bindSession;
        }
        try job.ui.emit(.{ .type = "turn_start", .request_hash = request_hash });
        self.job = job;
        if (scheduled == null and background_run == null) self.thread = std.Thread.spawn(.{}, Job.run, .{job}) catch |err| {
            self.job = null;
            return err;
        };
        return acknowledgement;
    }

    fn available(raw: *anyopaque) bool {
        const self: *Server = @ptrCast(@alignCast(raw));
        self.state_mutex.lockUncancelable(io.getIo());
        defer self.state_mutex.unlock(io.getIo());
        self.reap();
        return self.job == null;
    }

    fn scheduledTask(raw: *anyopaque, manager: workspace.Manager, schedule: scheduling.Schedule, cancel: *std.atomic.Value(bool)) !void {
        const self: *Server = @ptrCast(@alignCast(raw));
        const job = blk: {
            self.state_mutex.lockUncancelable(io.getIo());
            defer self.state_mutex.unlock(io.getIo());
            self.reap();
            if (self.job != null) return error.WorkspaceExecutionBusy;
            const invocation = try schedule_worker.prepare(manager, schedule);
            const id = try manager.alloc.print("schedule-{s}-{d}", .{ schedule.id, schedule.generation });
            if (!safeId(id)) return error.InvalidTurnId;
            const accepted = try self.start(manager.alloc, id, try value(manager.alloc, .{ .text = invocation.prompt, .session = invocation.session }), invocation);
            if (@import("../workspace/definition.zig").field(accepted, "already_accepted")) |retained| {
                if (retained == .bool and retained.bool) return error.ScheduledTurnAcceptanceUncertain;
            }
            const started = self.job orelse return error.ScheduledTurnAcceptanceUncertain;
            started.ui.emit(.{ .type = "scheduled_task", .schedule = schedule.id, .task = schedule.task, .turn = id }) catch |err| {
                started.finished.store(true, .release);
                return err;
            };
            break :blk started;
        };
        var cancellation: schedule_worker.Cancellation = .{ .ui = &job.ui, .source = cancel };
        const monitor = std.Thread.spawn(.{}, schedule_worker.Cancellation.loop, .{&cancellation}) catch |err| {
            job.finished.store(true, .release);
            return err;
        };
        // The worker owns this invocation; controls and replay use the same job
        // that ordinary prompts expose through the host.
        job.perform();
        cancellation.finished.store(true, .release);
        monitor.join();
        const exit_code = job.exit_code;
        const failure = schedule_worker.errorFromCode(job.error_code);
        job.finished.store(true, .release);
        if (cancel.load(.acquire)) return error.Cancelled;
        if (exit_code != 0) return failure;
    }

    fn events(self: *Server, arena: std.mem.Allocator, params: std.json.Value) !std.json.Value {
        const Query = struct { turn: []const u8, offset: u64 = 0 };
        const query = try std.json.parseFromValueLeaky(Query, arena, params, .{});
        if (!safeId(query.turn)) return error.InvalidTurnId;
        const path = try arena.print("{s}/{s}.ndjson", .{ self.journal_dir, query.turn });
        var file = try std.Io.Dir.openFileAbsolute(io.getIo(), path, .{ .follow_symlinks = false });
        defer file.close(io.getIo());
        const size = (try file.stat(io.getIo())).size;
        if (query.offset > size) return error.InvalidEventCursor;
        const buffer = try arena.alloc(u8, 2 * 1024 * 1024);
        var reader = file.reader(io.getIo(), buffer);
        try reader.seekTo(query.offset);
        var events_list: std.ArrayList(std.json.Value) = .empty;
        var next = query.offset;
        for (0..32) |_| {
            const line = try reader.interface.takeDelimiter('\n') orelse break;
            if (line.len == 0) continue;
            // A concurrently appended partial tail is retried from the same cursor.
            const event = parse(arena, line) catch break;
            try events_list.append(arena, event);
            next += line.len + 1;
        }
        return value(arena, .{ .events = events_list.items, .next_offset = next, .active = if (self.job) |job| std.mem.eql(u8, job.id, query.turn) and !job.finished.load(.acquire) else false });
    }
};

const BackgroundRun = struct {
    manager: workspace.Manager,
    entry: background.Record,
    authority: background_control.Authority,
    owner: []const u8,
    cancel: *std.atomic.Value(bool),

    const Monitor = struct {
        run_context: *BackgroundRun,
        ui: *interaction.Host,
        finished: std.atomic.Value(bool) = .init(false),
        checked_at: i64 = 0,
        wait_condition: ?background.WaitCondition = null,

        fn loop(self: *Monitor) void {
            while (!self.finished.load(.acquire)) {
                if (self.run_context.cancel.load(.acquire)) self.ui.stop();
                self.poll() catch |err| {
                    if (err != error.WorkspaceBusy and err != error.StaleBackgroundRecord) {
                        self.ui.emit(.{ .type = "notice", .text = @errorName(err) }) catch {};
                        self.ui.stop();
                    }
                };
                io.sleep(100 * std.time.ns_per_ms);
            }
        }

        fn poll(self: *Monitor) !void {
            var arena = std.heap.ArenaAllocator.init(std.heap.page_allocator);
            defer arena.deinit();
            var manager = self.run_context.manager;
            manager.alloc = arena.allocator();
            // Recheck binding identity without opening a Fossil checkout.
            _ = (try workspace.configured(manager.alloc)) orelse return error.WorkspaceBindingChanged;
            if (io.milliTimestamp() - self.checked_at >= 1000) {
                self.checked_at = io.milliTimestamp();
                try background_control.verifyLiveAuthority(manager, self.run_context.authority);
            }
            self.ui.mutex.lockUncancelable(io.getIo());
            const condition: ?background.WaitCondition = if (self.ui.approval_id != 0 or self.ui.question_id != 0) .input else if (self.ui.validation_id != 0) .validation else null;
            self.ui.mutex.unlock(io.getIo());
            if (condition != self.wait_condition) {
                const entry = (try manager.backgroundRecord(self.run_context.authority.task)) orelse return error.BackgroundDispatchRequired;
                const next = try background.setWaitCondition(entry, .{ .owner = self.run_context.owner, .generation = self.run_context.entry.generation }, condition, io.milliTimestamp());
                try manager.saveBackgroundRecord(next, try background_dispatch.digest(manager, entry));
                self.wait_condition = condition;
            }
            const parent = try background_control.path(manager, "controls", "placeholder");
            var dir = try std.Io.Dir.openDirAbsolute(io.getIo(), std.Io.Dir.path.dirname(parent).?, .{ .iterate = true });
            defer dir.close(io.getIo());
            var iterator = dir.iterate();
            var processed: usize = 0;
            while (try iterator.next(io.getIo())) |item| {
                if (item.kind != .file or !std.mem.endsWith(u8, item.name, ".json")) continue;
                const command = try background_control.loadCommand(manager, try background_control.path(manager, "controls", item.name));
                if (!std.mem.eql(u8, command.task, self.run_context.authority.task)) continue;
                if (!try background_control.claimCommand(manager, command)) continue;
                self.apply(manager, command) catch |err| {
                    try background_control.finishCommand(manager, command, @errorName(err));
                    continue;
                };
                try background_control.finishCommand(manager, command, null);
                if (command.action == .answer or command.action == .validation) try self.ui.emit(.{ .type = "input_resolved", .request_id = command.request_id });
                processed += 1;
                if (processed == 16) break;
            }
        }

        fn apply(self: *Monitor, manager: workspace.Manager, command: background_control.Command) !void {
            const entry = (try manager.backgroundRecord(command.task)) orelse return error.BackgroundDispatchRequired;
            if (!std.mem.eql(u8, command.workspace, manager.manifest.id) or entry.state != .running or command.generation != entry.generation or !std.mem.eql(u8, entry.owner.?, self.run_context.owner)) return error.StaleBackgroundOwner;
            switch (command.action) {
                .message, .steer => try self.ui.steer(command.text),
                .cancel => {
                    var next = entry;
                    next.cancel_requested = true;
                    next.updated_ms = io.milliTimestamp();
                    try manager.saveBackgroundRecord(next, try background_dispatch.digest(manager, entry));
                    self.ui.stop();
                },
                .answer => try self.ui.answer(command.request_id, command.approved, command.answers),
                .validation => try self.ui.validated(command.request_id, try std.json.Stringify.valueAlloc(manager.alloc, command.receipt orelse return error.MissingReceipt, .{})),
            }
        }
    };

    fn bindSession(raw: *anyopaque, session: []const u8) !void {
        const self: *BackgroundRun = @ptrCast(@alignCast(raw));
        try background_control.verifyLiveAuthority(self.manager, self.authority);
        self.entry = try background_dispatch.bind(self.manager, self.entry, self.owner, session);
        const task = try self.manager.loadTask(self.entry.task);
        _ = try self.manager.resumeTask(session, task.id, task.project_root);
    }

    fn execute(raw: *anyopaque, manager: workspace.Manager, entry: background.Record, authority: background_control.Authority, owner: []const u8, cancel: *std.atomic.Value(bool)) !void {
        const runner: *Runner = @ptrCast(@alignCast(raw));
        const journal_dir = try std.Io.Dir.path.join(manager.alloc, &.{ try background_control.directory(manager), "events" });
        try std.Io.Dir.cwd().createDirPath(io.getIo(), journal_dir);
        var server: Server = .{ .runner = runner.*, .journal_dir = journal_dir, .repository = manager.repository, .workspace_id = manager.manifest.id, .writer_queue = manager.writer_queue };
        const starting = (try background_dispatch.reserve(manager, entry, owner)) orelse return error.WorkspaceExecutionBusy;
        var context: BackgroundRun = .{ .manager = manager, .entry = starting, .authority = authority, .owner = owner, .cancel = cancel };
        const id = try manager.alloc.print("background-{s}-{d}", .{ entry.task, starting.generation });
        const prompt = try background_dispatch.workerPrompt(manager, starting);
        _ = try server.startWithBackground(manager.alloc, id, try value(manager.alloc, .{ .text = prompt, .session = starting.worker_session, .model = authority.model, .effort = authority.effort.label() }), null, &context);
        const job = server.job orelse return error.BackgroundHostUnavailable;
        defer job.destroy();
        var monitor_context: Monitor = .{ .run_context = &context, .ui = &job.ui, .checked_at = io.milliTimestamp() };
        const monitor = try std.Thread.spawn(.{}, Monitor.loop, .{&monitor_context});
        job.perform();
        monitor_context.finished.store(true, .release);
        monitor.join();
        if (context.entry.state == .running) {
            const final = try background_dispatch.finish(manager, context.entry, .{ .owner = owner, .generation = context.entry.generation }, job.error_code orelse if (job.exit_code == 0) "The worker retained unfinished work. Inspect its evidence before resuming." else "The worker stopped before verified publication.");
            try job.ui.emit(.{ .type = "background_outcome", .record = final, .fulfilled = final.state == .completed });
        } else {
            const current = (try manager.backgroundRecord(entry.task)) orelse return error.BackgroundDispatchRequired;
            const failed = try background.wait(current, .{ .owner = owner, .generation = starting.generation }, job.error_code orelse "The worker stopped during session preparation.", io.milliTimestamp());
            try manager.saveBackgroundRecord(failed, try background_dispatch.digest(manager, current));
            try job.ui.emit(.{ .type = "background_outcome", .record = failed, .fulfilled = false });
        }
    }
};

pub fn runBackground(runner: Runner) !void {
    @import("../agent/runtime/completion_review.zig").configureInvocation("ui-host");
    var setup = std.heap.ArenaAllocator.init(alloc);
    defer setup.deinit();
    const manager = try workspace.Manager.ensureBound(setup.allocator());
    const lock_path = try background_control.path(manager, "", "host.lock");
    var lock = try std.Io.Dir.createFileAbsolute(io.getIo(), lock_path, .{ .truncate = false, .permissions = .fromMode(0o600) });
    defer lock.close(io.getIo());
    if (!try lock.tryLock(io.getIo(), .exclusive)) return;
    defer lock.unlock(io.getIo());
    std.Io.Dir.deleteFileAbsolute(io.getIo(), try background_control.path(manager, "", "stop")) catch |err| if (err != error.FileNotFound) return err;
    workspace.configureHostBinding(.{ .repository = manager.repository, .workspace_id = manager.manifest.id });
    defer workspace.configureHostBinding(null);
    var writer_queue: workspace.WriterQueue = .{};
    defer writer_queue.deinit();
    var queued_manager = manager;
    queued_manager.writer_queue = &writer_queue;
    var executor = runner;
    var worker: @import("../workspace/background_worker.zig").Worker = .{ .manager = queued_manager, .executor = .{ .context = &executor, .run = BackgroundRun.execute } };
    defer worker.deinit();
    try worker.loop();
}

fn snapshotArgs(arena: std.mem.Allocator, action: []const u8, id: ?[]const u8, entity: ?[]const u8, offset: usize) ![]const [:0]const u8 {
    var result: std.ArrayList([:0]const u8) = .empty;
    const simple = [_][]const u8{ "status", "models", "permissions", "doctor", "credits" };
    var accepted = false;
    for (simple) |name| if (std.mem.eql(u8, name, action)) {
        try result.append(arena, try arena.dupeSentinel(u8, name, 0));
        accepted = true;
        break;
    };
    if (std.mem.eql(u8, action, "sessions")) {
        try result.appendSlice(arena, &.{ "sessions", "--all" });
        accepted = true;
    }
    if (std.mem.eql(u8, action, "session")) {
        const selected = id orelse return error.SessionIdRequired;
        if (!safeSessionId(selected)) return error.InvalidSessionId;
        try result.appendSlice(arena, &.{ "session", "--id", try arena.dupeSentinel(u8, selected, 0) });
        accepted = true;
    }
    if (std.mem.eql(u8, action, "workspace")) {
        try result.appendSlice(arena, &.{ "workspace", "list" });
        accepted = true;
    }
    if (std.mem.eql(u8, action, "mcp")) {
        try result.appendSlice(arena, &.{ "mcp", "list" });
        accepted = true;
    }
    if (std.mem.eql(u8, action, "usage")) {
        try result.appendSlice(arena, &.{ "usage", "--period", "month" });
        accepted = true;
    }
    if (std.mem.startsWith(u8, action, "fossil.")) {
        const verb = action[7..];
        for ([_][]const u8{ "status", "tasks", "history", "verify", "audit", "query", "diff" }) |name| if (std.mem.eql(u8, verb, name)) {
            try result.appendSlice(arena, &.{ "fossil", try arena.dupeSentinel(u8, name, 0) });
            accepted = true;
            if (std.mem.eql(u8, verb, "query")) {
                try result.append(arena, try arena.dupeSentinel(u8, entity orelse "omos_task", 0));
                try result.appendSlice(arena, &.{ "--offset", try arena.dupeSentinel(u8, try arena.print("{d}", .{offset}), 0) });
            }
            if (std.mem.eql(u8, verb, "diff")) try result.append(arena, try arena.dupeSentinel(u8, id orelse return error.TaskIdRequired, 0));
            break;
        };
        if (std.mem.eql(u8, verb, "definition")) {
            try result.appendSlice(arena, &.{ "fossil", "definition", "show" });
            accepted = true;
        }
    }
    if (!accepted) return error.UnsupportedSnapshot;
    try result.append(arena, "--json");
    return result.toOwnedSlice(arena);
}

pub fn run(runner: Runner) !void {
    @import("../agent/runtime/completion_review.zig").configureInvocation("ui-host");
    var setup = std.heap.ArenaAllocator.init(alloc);
    defer setup.deinit();
    var writer_queue: workspace.WriterQueue = .{};
    defer writer_queue.deinit();
    var binding = try workspace.Manager.ensureBound(setup.allocator());
    binding.writer_queue = &writer_queue;
    workspace.configureHostBinding(.{ .repository = binding.repository, .workspace_id = binding.manifest.id });
    defer workspace.configureHostBinding(null);
    var maintenance: @import("../workspace/projection_maintenance.zig").Worker = .{ .manager = binding };
    const maintenance_thread = try std.Thread.spawn(.{}, @import("../workspace/projection_maintenance.zig").Worker.loop, .{&maintenance});
    defer {
        maintenance.stopping.store(true, .release);
        maintenance_thread.join();
    }
    const home = io.getenv("HOME") orelse return error.HomeUnavailable;
    const directory = try alloc.print("{s}/.fx/ui-host/{s}", .{ home, try workspace.hash(alloc, try io.realpathAlloc(alloc, ".")) });
    defer alloc.free(directory);
    try std.Io.Dir.cwd().createDirPath(io.getIo(), directory);
    var server: Server = .{ .runner = runner, .journal_dir = directory, .repository = binding.repository, .workspace_id = binding.manifest.id, .writer_queue = &writer_queue };
    var scheduler: schedule_worker.Scheduler = .{ .manager = binding, .executor = .{ .context = &server, .run = Server.scheduledTask, .available = Server.available } };
    const scheduler_thread = try std.Thread.spawn(.{}, schedule_worker.Scheduler.loop, .{&scheduler});
    defer {
        scheduler.stopping.store(true, .release);
        server.state_mutex.lockUncancelable(io.getIo());
        if (server.job) |job| job.ui.stop();
        server.state_mutex.unlock(io.getIo());
        scheduler_thread.join();
        if (server.job) |job| {
            if (server.thread) |thread| thread.join();
            job.destroy();
        }
    }
    const buffer = try alloc.alloc(u8, 12 * 1024 * 1024);
    defer alloc.free(buffer);
    var reader = std.Io.File.stdin().reader(io.getIo(), buffer);
    while (try reader.interface.takeDelimiter('\n')) |line| {
        var arena = std.heap.ArenaAllocator.init(std.heap.page_allocator);
        defer arena.deinit();
        server.dispatch(arena.allocator(), line) catch |err| try server.respond("invalid", .null, @errorName(err));
    }
}

fn output(line: []const u8) !void {
    var buffer: [4096]u8 = undefined;
    var writer = std.Io.File.stdout().writer(io.getIo(), &buffer);
    try writer.interface.writeAll(line);
    try writer.interface.writeByte('\n');
    try writer.interface.flush();
}
fn safeSessionId(id: []const u8) bool {
    @import("../session/session_store.zig").validateSessionId(id) catch return false;
    return true;
}

fn safeId(id: []const u8) bool {
    if (id.len == 0 or id.len > 128) return false;
    for (id) |ch| if (!std.ascii.isAlphanumeric(ch) and ch != '-') return false;
    return true;
}
fn parse(arena: std.mem.Allocator, bytes: []const u8) !std.json.Value {
    return std.json.parseFromSliceLeaky(std.json.Value, arena, bytes, .{});
}
fn value(arena: std.mem.Allocator, data: anytype) !std.json.Value {
    return parse(arena, try std.json.Stringify.valueAlloc(arena, data, .{}));
}

test "UI host snapshot vocabulary cannot execute arbitrary commands" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    try std.testing.expectError(error.UnsupportedSnapshot, snapshotArgs(arena.allocator(), "shell", null, null, 0));
    try std.testing.expectError(error.UnsupportedSnapshot, snapshotArgs(arena.allocator(), "fossil.recover", null, null, 0));
    try std.testing.expect(!safeId("../session"));
    try std.testing.expect(!safeSessionId("../session"));
    try std.testing.expect(safeSessionId("native_id.with-dash"));
    try std.testing.expect(safeId("browser-turn-123"));
}

test "UI host advertises trust_tiers_v1 and quarantined_reader_v1 and validates prompt trust tiers" {
    var has_trust_tiers = false;
    var has_quarantined_reader = false;
    for (host_capabilities) |cap| {
        if (std.mem.eql(u8, cap, "trust_tiers_v1")) has_trust_tiers = true;
        if (std.mem.eql(u8, cap, "quarantined_reader_v1")) has_quarantined_reader = true;
    }
    try std.testing.expect(has_trust_tiers);
    try std.testing.expect(has_quarantined_reader);

    var arena_state = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();

    // Default private prompt omits --trust-tier
    const default_prompt = try std.json.parseFromSliceLeaky(Server.Prompt, arena, "{\"text\":\"hello\"}", .{});
    const default_prepared = try Server.preparePromptArgs(arena, default_prompt);
    try std.testing.expectEqual(trust_tier.TrustTier.private, default_prepared.policy.tier);
    for (default_prepared.args) |arg| {
        try std.testing.expect(!std.mem.eql(u8, arg, "--trust-tier"));
        try std.testing.expect(!std.mem.eql(u8, arg, "--untrusted-mode"));
    }

    // Shared prompt with session forwards --trust-tier shared and --resume-id without --no-save
    const shared_prompt = try std.json.parseFromSliceLeaky(
        Server.Prompt,
        arena,
        "{\"text\":\"hello team\",\"session\":\"group-thread-1\",\"trust_tier\":\"shared\"}",
        .{},
    );
    const shared_prepared = try Server.preparePromptArgs(arena, shared_prompt);
    try std.testing.expectEqual(trust_tier.TrustTier.shared, shared_prepared.policy.tier);
    var saw_trust_flag = false;
    var saw_shared = false;
    var saw_resume_id = false;
    for (shared_prepared.args, 0..) |arg, idx| {
        try std.testing.expect(!std.mem.eql(u8, arg, "--no-save"));
        if (std.mem.eql(u8, arg, "--trust-tier") and idx + 1 < shared_prepared.args.len) {
            saw_trust_flag = true;
            saw_shared = std.mem.eql(u8, shared_prepared.args[idx + 1], "shared");
        }
        if (std.mem.eql(u8, arg, "--resume-id")) saw_resume_id = true;
    }
    try std.testing.expect(saw_trust_flag and saw_shared and saw_resume_id);

    // Untrusted reader prompt forwards both --trust-tier untrusted and --untrusted-mode reader
    const reader_prompt = try std.json.parseFromSliceLeaky(
        Server.Prompt,
        arena,
        "{\"text\":\"read this\",\"trust_tier\":\"untrusted\",\"untrusted_mode\":\"reader\"}",
        .{},
    );
    const reader_prepared = try Server.preparePromptArgs(arena, reader_prompt);
    try std.testing.expectEqual(trust_tier.TrustTier.untrusted, reader_prepared.policy.tier);
    try std.testing.expectEqual(trust_tier.UntrustedMode.reader, reader_prepared.policy.untrusted_mode);
    var saw_untrusted = false;
    var saw_reader = false;
    for (reader_prepared.args, 0..) |arg, idx| {
        if (std.mem.eql(u8, arg, "--trust-tier") and idx + 1 < reader_prepared.args.len) {
            saw_untrusted = std.mem.eql(u8, reader_prepared.args[idx + 1], "untrusted");
        }
        if (std.mem.eql(u8, arg, "--untrusted-mode") and idx + 1 < reader_prepared.args.len) {
            saw_reader = std.mem.eql(u8, reader_prepared.args[idx + 1], "reader");
        }
    }
    try std.testing.expect(saw_untrusted and saw_reader);

    // Invalid trust_tier / untrusted_mode inputs are rejected cleanly
    for ([_][]const u8{
        "{\"text\":\"hi\",\"trust_tier\":\"admin\"}",
        "{\"text\":\"hi\",\"trust_tier\":\"shared\",\"untrusted_mode\":\"reader\"}",
        "{\"text\":\"hi\",\"untrusted_mode\":\"chat\"}",
        "{\"text\":\"hi\",\"trust_tier\":\"untrusted\",\"untrusted_mode\":\"shell\"}",
    }) |bad_json| {
        const bad_prompt = try std.json.parseFromSliceLeaky(Server.Prompt, arena, bad_json, .{});
        try std.testing.expectError(error.InvalidTrustTier, Server.preparePromptArgs(arena, bad_prompt));
    }
}

test "UI host turn journal caps runaway NDJSON writes with one truncation notice and preserves turn_end" {
    const test_alloc = std.testing.allocator;
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();

    const file = try tmp.dir.createFile(std.testing.io, "runaway-turn.ndjson", .{ .read = true });
    defer file.close(std.testing.io);

    try std.testing.expectEqual(@as(u64, 16 * 1024 * 1024), max_turn_journal_bytes);

    var journal: TurnJournal = .{
        .file = file,
        .max_bytes = 2048,
    };

    var arena_state = std.heap.ArenaAllocator.init(test_alloc);
    defer arena_state.deinit();
    const arena = arena_state.allocator();

    const delta_val = try parse(arena, "{\"type\":\"text_delta\",\"text\":\"\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\"}");
    var emitted_count: usize = 0;
    var notice_count: usize = 0;
    for (0..200) |_| {
        if (try journal.append(test_alloc, "turn-cap-test", "text_delta", delta_val)) |line| {
            defer test_alloc.free(line);
            emitted_count += 1;
            if (std.mem.find(u8, line, "\"code\":\"journal_truncated\"") != null) {
                notice_count += 1;
            }
        }
    }
    try std.testing.expect(journal.truncated);
    try std.testing.expect(emitted_count > 1);
    try std.testing.expectEqual(@as(usize, 1), notice_count);

    // Compact terminal turn_end still fits inside the reserved headroom.
    const end_val = try parse(arena, "{\"type\":\"turn_end\",\"exit_code\":0}");
    const end_line = (try journal.append(test_alloc, "turn-cap-test", "turn_end", end_val)) orelse
        return error.TestExpectedTurnEnd;
    defer test_alloc.free(end_line);
    try std.testing.expect(std.mem.find(u8, end_line, "\"type\":\"turn_end\"") != null);

    const stat = try file.stat(std.testing.io);
    try std.testing.expect(stat.size <= journal.max_bytes);
    try std.testing.expectEqual(journal.position, stat.size);

    const raw = try tmp.dir.readFileAlloc(std.testing.io, "runaway-turn.ndjson", test_alloc, .limited(4096));
    defer test_alloc.free(raw);
    var lines = std.mem.splitScalar(u8, std.mem.trimEnd(u8, raw, "\n"), '\n');
    var parsed_notices: usize = 0;
    var saw_turn_end = false;
    while (lines.next()) |line| {
        const entry = try parse(arena, line);
        const data = @import("../workspace/definition.zig").field(entry, "data").?;
        if (std.mem.eql(u8, @import("../workspace/definition.zig").text(data, "code"), "journal_truncated")) {
            parsed_notices += 1;
        }
        if (std.mem.eql(u8, @import("../workspace/definition.zig").text(data, "type"), "turn_end")) {
            saw_turn_end = true;
        }
    }
    try std.testing.expectEqual(@as(usize, 1), parsed_notices);
    try std.testing.expect(saw_turn_end);
}
