//! Background cleanup of verified disposable views. Durable drafts and process
//! lifetime pins stay outside the eviction budget.
const std = @import("std");
const io = @import("../shared/io.zig");
const workspace = @import("fossil_workspace.zig");
const idle_poll = @import("idle_poll.zig");

pub const Worker = struct {
    manager: workspace.Manager,
    stopping: std.atomic.Value(bool) = .init(false),

    pub fn loop(self: *Worker) void {
        const path = std.Io.Dir.path.join(std.heap.c_allocator, &.{ self.manager.root, "projection-maintenance.lock" }) catch return;
        defer std.heap.c_allocator.free(path);
        const pin = (@import("../shared/resource_pin.zig").tryExclusive(path) catch return) orelse return;
        defer pin.close();
        const watch_paths = idle_poll.repositoryWatchPaths(
            std.heap.c_allocator,
            self.manager.repository,
            self.manager.root,
            &.{ "tasks", "projections" },
        ) catch return;
        defer idle_poll.freeWatchPaths(std.heap.c_allocator, watch_paths);

        var backoff = idle_poll.Backoff.init(500, 10_000);
        while (!self.stopping.load(.acquire)) {
            const now = io.milliTimestamp();
            const fp = idle_poll.statFingerprint(watch_paths);
            if (!backoff.shouldPoll(now, fp)) {
                backoff.observeSkipped();
                backoff.sleepCancellable(&self.stopping);
                continue;
            }
            var arena = std.heap.ArenaAllocator.init(std.heap.page_allocator);
            defer arena.deinit();
            var manager = self.manager;
            manager.alloc = arena.allocator();
            manager.operation_control = .{ .cancel = &self.stopping, .deadline = .fromNow(io.getIo(), .{ .clock = .awake, .raw = .fromSeconds(15) }) };
            if (@import("filesystem_projection.zig").collect(manager, .trim)) |report| {
                const after_fp = idle_poll.statFingerprint(watch_paths);
                backoff.observePoll(io.milliTimestamp(), after_fp, report.removed > 0);
            } else |err| {
                if (err != error.Cancelled and err != error.Timeout) @import("../shared/debug_trace.zig").logf("workspace", "projection maintenance retained views: {s}", .{@errorName(err)});
                backoff.observeError();
            }
            if (self.stopping.load(.acquire)) return;
            backoff.sleepCancellable(&self.stopping);
        }
    }
};

/// The worker borrows repository identity from a live turn. Stop and join it
/// before releasing that turn's arena, including on partial startup failures.
pub const Handle = struct {
    worker: *Worker,
    thread: std.Thread,

    pub fn start(manager: workspace.Manager) !Handle {
        const worker = try std.heap.c_allocator.create(Worker);
        errdefer std.heap.c_allocator.destroy(worker);
        worker.* = .{ .manager = manager };
        return .{ .worker = worker, .thread = try std.Thread.spawn(.{}, Worker.loop, .{worker}) };
    }

    pub fn stop(self: Handle) void {
        self.worker.stopping.store(true, .release);
        self.thread.join();
        std.heap.c_allocator.destroy(self.worker);
    }
};
