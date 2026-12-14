//! Zero-fork idle change detection and adaptive polling backoff for workspace
//! background workers.
//!
//! Workers stat the Fossil repository, WAL/SHM sidecars, and relevant state
//! directories before spawning any Fossil subprocess or taking writer leases.
//! When the previous poll observed zero pending work and the stat fingerprint
//! is unchanged, polling backs off adaptively while still enforcing a periodic
//! safety-net check for coarse-granularity filesystems.
const std = @import("std");
const io = @import("../shared/io.zig");

pub const Fingerprint = [32]u8;

/// Default safety-net interval (30s) for forcing a full check even if stat
/// metadata looks unchanged.
pub const default_safety_net_ms: i64 = 30_000;

/// Maximum sleep slice when waiting between polls so thread shutdown stays
/// prompt even during long idle backoffs.
const cancel_slice_ms: i64 = 200;

/// Compute a lightweight stat-only fingerprint across `paths`. Never forks a
/// subprocess, opens file contents, or acquires locks.
pub fn statFingerprint(paths: []const []const u8) Fingerprint {
    var hasher = std.crypto.hash.sha2.Sha256.init(.{});
    for (paths) |path| {
        hasher.update(path);
        hasher.update(&.{0});
        const stat = std.Io.Dir.cwd().statFile(io.getIo(), path, .{ .follow_symlinks = false }) catch |err| {
            hasher.update(&.{0});
            hasher.update(@errorName(err));
            hasher.update(&.{0});
            continue;
        };
        hasher.update(&.{1});
        const kind_byte: u8 = @backingInt(stat.kind);
        hasher.update(&.{kind_byte});
        hashInt(&hasher, u64, @intCast(stat.inode));
        hashInt(&hasher, u64, stat.size);
        hashInt(&hasher, i128, stat.mtime.nanoseconds);
        hashInt(&hasher, i128, stat.ctime.nanoseconds);
    }
    var digest: Fingerprint = undefined;
    hasher.final(&digest);
    return digest;
}

fn hashInt(hasher: *std.crypto.hash.sha2.Sha256, comptime T: type, value: T) void {
    var bytes: [@sizeOf(T)]u8 = undefined;
    std.mem.writeInt(T, &bytes, value, .little);
    hasher.update(&bytes);
}

/// Build the set of repository, WAL/journal sidecar, and state-directory paths
/// watched by a workspace background worker. Caller owns the returned slice and
/// each path string (typically arena-allocated).
pub fn repositoryWatchPaths(
    alloc: std.mem.Allocator,
    repository: []const u8,
    root: []const u8,
    subdirs: []const []const u8,
) ![]const []const u8 {
    var paths: std.ArrayList([]const u8) = .empty;
    errdefer {
        for (paths.items) |p| alloc.free(p);
        paths.deinit(alloc);
    }
    try paths.append(alloc, try alloc.dupe(u8, repository));
    try paths.append(alloc, try alloc.print("{s}-wal", .{repository}));
    try paths.append(alloc, try alloc.print("{s}-shm", .{repository}));
    try paths.append(alloc, try alloc.print("{s}-journal", .{repository}));
    for (subdirs) |sub| {
        try paths.append(alloc, try std.Io.Dir.path.join(alloc, &.{ root, sub }));
    }
    return paths.toOwnedSlice(alloc);
}

pub fn freeWatchPaths(alloc: std.mem.Allocator, paths: []const []const u8) void {
    for (paths) |p| alloc.free(p);
    alloc.free(paths);
}

/// Escalate idle sleep cadence smoothly along `200ms -> 500ms -> 1s -> 2s -> 5s -> 10s`,
/// bounded by `[min_ms, max_ms]`.
pub fn nextDelayMs(current_ms: i64, min_ms: i64, max_ms: i64) i64 {
    const clamped_min = @max(@as(i64, 1), min_ms);
    const clamped_max = @max(clamped_min, max_ms);
    const ladder = [_]i64{ 200, 500, 1_000, 2_000, 5_000, 10_000 };
    for (ladder) |step| {
        if (step > current_ms and step >= clamped_min) {
            return @min(step, clamped_max);
        }
    }
    return clamped_max;
}

pub const Backoff = struct {
    min_ms: i64,
    max_ms: i64,
    safety_net_ms: i64 = default_safety_net_ms,
    current_ms: i64,
    idle_known: bool = false,
    last_fingerprint: Fingerprint = @splat(0),
    last_full_poll_ms: i64 = 0,

    pub fn init(min_ms: i64, max_ms: i64) Backoff {
        const clamped_min = @max(@as(i64, 1), min_ms);
        const clamped_max = @max(clamped_min, max_ms);
        return .{
            .min_ms = clamped_min,
            .max_ms = clamped_max,
            .current_ms = clamped_min,
        };
    }

    /// Returns true if the worker should execute a full poll now.
    /// Immediately resets to `min_ms` when the stat fingerprint changed.
    pub fn shouldPoll(self: *Backoff, now_ms: i64, current_fp: Fingerprint) bool {
        if (!self.idle_known) return true;
        if (!std.mem.eql(u8, &self.last_fingerprint, &current_fp)) {
            self.resetFast();
            return true;
        }
        if (now_ms - self.last_full_poll_ms >= self.safety_net_ms) {
            return true;
        }
        return false;
    }

    /// Record the outcome of a completed full poll.
    pub fn observePoll(self: *Backoff, now_ms: i64, fp: Fingerprint, has_pending_work: bool) void {
        self.last_fingerprint = fp;
        self.last_full_poll_ms = now_ms;
        if (has_pending_work) {
            self.idle_known = false;
            self.current_ms = self.min_ms;
        } else {
            self.idle_known = true;
            self.current_ms = nextDelayMs(self.current_ms, self.min_ms, self.max_ms);
        }
    }

    /// Record a skipped idle poll and advance the sleep interval toward `max_ms`.
    pub fn observeSkipped(self: *Backoff) void {
        self.current_ms = nextDelayMs(self.current_ms, self.min_ms, self.max_ms);
    }

    /// Record a transient poll error without marking the workspace permanently
    /// idle; back off gently before retrying.
    pub fn observeError(self: *Backoff) void {
        self.idle_known = false;
        self.current_ms = nextDelayMs(self.current_ms, self.min_ms, self.max_ms);
    }

    /// Reset immediately to fast polling.
    pub fn resetFast(self: *Backoff) void {
        self.idle_known = false;
        self.current_ms = self.min_ms;
    }

    /// Sleep for `self.current_ms` in short slices so shutdown signals wake
    /// the worker promptly.
    pub fn sleepCancellable(self: *const Backoff, stopping: *const std.atomic.Value(bool)) void {
        var remaining = self.current_ms;
        while (remaining > 0) {
            if (stopping.load(.acquire)) return;
            const slice = @min(remaining, cancel_slice_ms);
            std.Io.sleep(io.getIo(), .fromMilliseconds(slice), .awake) catch {};
            remaining -= slice;
        }
    }
};

test "adaptive idle backoff escalates smoothly and resets immediately on work or mtime change" {
    var backoff = Backoff.init(200, 5_000);
    const fp_a: Fingerprint = @splat(0xaa);
    const fp_b: Fingerprint = @splat(0xbb);

    // First iteration always polls.
    try std.testing.expect(backoff.shouldPoll(1_000, fp_a));
    try std.testing.expectEqual(@as(i64, 200), backoff.current_ms);

    // Idle poll transitions to idle_known and steps 200 -> 500ms.
    backoff.observePoll(1_000, fp_a, false);
    try std.testing.expect(backoff.idle_known);
    try std.testing.expectEqual(@as(i64, 500), backoff.current_ms);

    // Unchanged fingerprint within safety net skips polling and escalates to 5s cap.
    try std.testing.expect(!backoff.shouldPoll(1_500, fp_a));
    backoff.observeSkipped();
    try std.testing.expectEqual(@as(i64, 1_000), backoff.current_ms);

    try std.testing.expect(!backoff.shouldPoll(2_500, fp_a));
    backoff.observeSkipped();
    try std.testing.expectEqual(@as(i64, 2_000), backoff.current_ms);

    try std.testing.expect(!backoff.shouldPoll(4_500, fp_a));
    backoff.observeSkipped();
    try std.testing.expectEqual(@as(i64, 5_000), backoff.current_ms);

    // Stays capped at 5s while unchanged.
    try std.testing.expect(!backoff.shouldPoll(9_500, fp_a));
    backoff.observeSkipped();
    try std.testing.expectEqual(@as(i64, 5_000), backoff.current_ms);

    // Safety net fires after 30s even with unchanged fingerprint.
    try std.testing.expect(backoff.shouldPoll(31_000, fp_a));
    backoff.observePoll(31_000, fp_a, false);
    try std.testing.expectEqual(@as(i64, 5_000), backoff.current_ms);
    try std.testing.expect(!backoff.shouldPoll(36_000, fp_a));

    // Fingerprint change wakes up IMMEDIATELY and resets to min_ms (200ms).
    try std.testing.expect(backoff.shouldPoll(36_100, fp_b));
    try std.testing.expectEqual(@as(i64, 200), backoff.current_ms);
    try std.testing.expect(!backoff.idle_known);

    // Active work keeps min_ms polling cadence.
    backoff.observePoll(36_100, fp_b, true);
    try std.testing.expectEqual(@as(i64, 200), backoff.current_ms);
    try std.testing.expect(!backoff.idle_known);
    try std.testing.expect(backoff.shouldPoll(36_300, fp_b));
}

test "projection maintenance backoff caps at 10s" {
    var backoff = Backoff.init(500, 10_000);
    const fp: Fingerprint = @splat(0x11);
    backoff.observePoll(0, fp, false);
    try std.testing.expectEqual(@as(i64, 1_000), backoff.current_ms);
    backoff.observeSkipped();
    try std.testing.expectEqual(@as(i64, 2_000), backoff.current_ms);
    backoff.observeSkipped();
    try std.testing.expectEqual(@as(i64, 5_000), backoff.current_ms);
    backoff.observeSkipped();
    try std.testing.expectEqual(@as(i64, 10_000), backoff.current_ms);
    backoff.observeSkipped();
    try std.testing.expectEqual(@as(i64, 10_000), backoff.current_ms);
}

test "statFingerprint detects repository, WAL, and watched directory mutations without forking" {
    const alloc = std.testing.allocator;
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();

    const root = try io.dirRealpathAlloc(alloc, tmp.dir, ".");
    defer alloc.free(root);
    const repo_path = try std.Io.Dir.path.join(alloc, &.{ root, "omos.fossil" });
    defer alloc.free(repo_path);
    const wal_path = try std.Io.Dir.path.join(alloc, &.{ root, "omos.fossil-wal" });
    defer alloc.free(wal_path);
    const tasks_dir = try std.Io.Dir.path.join(alloc, &.{ root, "tasks" });
    defer alloc.free(tasks_dir);

    try tmp.dir.writeFile(std.testing.io, .{ .sub_path = "omos.fossil", .data = "initial-repo" });
    try tmp.dir.createDir(std.testing.io, "tasks", .fromMode(0o700));

    const watch = try repositoryWatchPaths(alloc, repo_path, root, &.{"tasks"});
    defer freeWatchPaths(alloc, watch);

    var backoff = Backoff.init(200, 5_000);
    const fp1 = statFingerprint(watch);
    const fp1_repeat = statFingerprint(watch);
    try std.testing.expectEqualSlices(u8, &fp1, &fp1_repeat);

    // Confirm idle -> unchanged files skip redundant polls.
    try std.testing.expect(backoff.shouldPoll(10_000, fp1));
    backoff.observePoll(10_000, fp1, false);
    try std.testing.expect(!backoff.shouldPoll(10_500, fp1_repeat));
    backoff.observeSkipped();
    try std.testing.expectEqual(@as(i64, 1_000), backoff.current_ms);

    // Creating/updating .fossil-wal immediately changes fingerprint and resets to fast poll.
    try tmp.dir.writeFile(std.testing.io, .{ .sub_path = "omos.fossil-wal", .data = "wal-frame-1" });
    const fp2 = statFingerprint(watch);
    try std.testing.expect(!std.mem.eql(u8, &fp1, &fp2));
    try std.testing.expect(backoff.shouldPoll(10_600, fp2));
    try std.testing.expectEqual(@as(i64, 200), backoff.current_ms);

    // Mark idle again on fp2, then grow .fossil-wal size -> immediate wake-up.
    backoff.observePoll(10_600, fp2, false);
    try std.testing.expect(!backoff.shouldPoll(11_000, fp2));
    try std.testing.expectEqual(@as(i64, 500), backoff.current_ms);

    try std.Io.Dir.cwd().writeFile(std.testing.io, .{ .sub_path = wal_path, .data = "wal-frame-1-plus-more-bytes" });
    const fp3 = statFingerprint(watch);
    try std.testing.expect(!std.mem.eql(u8, &fp2, &fp3));
    try std.testing.expect(backoff.shouldPoll(11_100, fp3));
    try std.testing.expectEqual(@as(i64, 200), backoff.current_ms);

    // Mark idle again on fp3, then add a file in watched tasks dir -> immediate wake-up.
    backoff.observePoll(11_100, fp3, false);
    try std.testing.expect(!backoff.shouldPoll(11_200, fp3));
    const task_file = try std.Io.Dir.path.join(alloc, &.{ tasks_dir, "task-1.json" });
    defer alloc.free(task_file);
    try std.Io.Dir.cwd().writeFile(std.testing.io, .{ .sub_path = task_file, .data = "{}" });
    const fp4 = statFingerprint(watch);
    try std.testing.expect(!std.mem.eql(u8, &fp3, &fp4));
    try std.testing.expect(backoff.shouldPoll(11_300, fp4));
    try std.testing.expectEqual(@as(i64, 200), backoff.current_ms);
}
