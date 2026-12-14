//! Direct read-only SQLite reader for Fossil repositories.
//!
//! Reads `blob` and `delta` tables directly via libsqlite3 with
//! `SQLITE_OPEN_READONLY` and `sqlite3_busy_timeout`, bypassing `fossil`
//! subprocess spawning for read-only queries, revision lookups, and file
//! retrieval at a revision.
const std = @import("std");
const io_mod = @import("../shared/io.zig");
const fossil_manifest = @import("fossil_manifest.zig");

const c = struct {
    pub const sqlite3 = opaque {};
    pub const sqlite3_stmt = opaque {};

    pub const SQLITE_OK: c_int = 0;
    pub const SQLITE_PERM: c_int = 3;
    pub const SQLITE_BUSY: c_int = 5;
    pub const SQLITE_LOCKED: c_int = 6;
    pub const SQLITE_READONLY: c_int = 8;
    pub const SQLITE_CORRUPT: c_int = 11;
    pub const SQLITE_CANTOPEN: c_int = 14;
    pub const SQLITE_NOTADB: c_int = 26;
    pub const SQLITE_ROW: c_int = 100;
    pub const SQLITE_DONE: c_int = 101;

    pub const SQLITE_OPEN_READONLY: c_int = 0x00000001;
    pub const SQLITE_OPEN_READWRITE: c_int = 0x00000002;
    pub const SQLITE_OPEN_CREATE: c_int = 0x00000004;
    pub const SQLITE_OPEN_NOMUTEX: c_int = 0x00008000;

    pub const SQLITE_INTEGER: c_int = 1;
    pub const SQLITE_FLOAT: c_int = 2;
    pub const SQLITE_TEXT: c_int = 3;
    pub const SQLITE_BLOB: c_int = 4;
    pub const SQLITE_NULL: c_int = 5;

    pub const SQLITE_STATIC: ?*const fn (?*anyopaque) callconv(.c) void = null;

    pub extern "c" fn sqlite3_open_v2(
        filename: [*:0]const u8,
        ppDb: *?*sqlite3,
        flags: c_int,
        zVfs: ?[*:0]const u8,
    ) c_int;
    pub extern "c" fn sqlite3_close(db: *sqlite3) c_int;
    pub extern "c" fn sqlite3_busy_timeout(db: *sqlite3, ms: c_int) c_int;
    pub extern "c" fn sqlite3_prepare_v2(
        db: *sqlite3,
        zSql: [*]const u8,
        nByte: c_int,
        ppStmt: *?*sqlite3_stmt,
        pzTail: ?*?[*:0]const u8,
    ) c_int;
    pub extern "c" fn sqlite3_finalize(pStmt: *sqlite3_stmt) c_int;
    pub extern "c" fn sqlite3_stmt_readonly(pStmt: *sqlite3_stmt) c_int;
    pub extern "c" fn sqlite3_bind_text(
        pStmt: *sqlite3_stmt,
        idx: c_int,
        val: [*]const u8,
        n: c_int,
        destructor: ?*const fn (?*anyopaque) callconv(.c) void,
    ) c_int;
    pub extern "c" fn sqlite3_bind_blob(
        pStmt: *sqlite3_stmt,
        idx: c_int,
        val: *const anyopaque,
        n: c_int,
        destructor: ?*const fn (?*anyopaque) callconv(.c) void,
    ) c_int;
    pub extern "c" fn sqlite3_bind_int64(pStmt: *sqlite3_stmt, idx: c_int, val: i64) c_int;
    pub extern "c" fn sqlite3_bind_null(pStmt: *sqlite3_stmt, idx: c_int) c_int;
    pub extern "c" fn sqlite3_step(pStmt: *sqlite3_stmt) c_int;
    pub extern "c" fn sqlite3_column_count(pStmt: *sqlite3_stmt) c_int;
    pub extern "c" fn sqlite3_column_name(pStmt: *sqlite3_stmt, N: c_int) ?[*:0]const u8;
    pub extern "c" fn sqlite3_column_type(pStmt: *sqlite3_stmt, iCol: c_int) c_int;
    pub extern "c" fn sqlite3_column_int64(pStmt: *sqlite3_stmt, iCol: c_int) i64;
    pub extern "c" fn sqlite3_column_double(pStmt: *sqlite3_stmt, iCol: c_int) f64;
    pub extern "c" fn sqlite3_column_bytes(pStmt: *sqlite3_stmt, iCol: c_int) c_int;
    pub extern "c" fn sqlite3_column_text(pStmt: *sqlite3_stmt, iCol: c_int) ?[*]const u8;
    pub extern "c" fn sqlite3_column_blob(pStmt: *sqlite3_stmt, iCol: c_int) ?*const anyopaque;
    pub extern "c" fn sqlite3_exec(
        db: *sqlite3,
        sql: [*:0]const u8,
        callback: ?*const anyopaque,
        arg: ?*anyopaque,
        errmsg: ?*[*:0]u8,
    ) c_int;
};

const Allocator = std.mem.Allocator;

const max_delta_chain_depth: usize = 65536;
const max_artifact_bytes: usize = 64 * 1024 * 1024;
const busy_timeout_ms: c_int = 5000;

pub const Value = union(enum) {
    null_val,
    integer: i64,
    float: f64,
    text: []const u8,
    blob: []const u8,
};

pub const QueryResult = struct {
    columns: []const []const u8,
    rows: []const []const Value,

    pub fn deinit(self: QueryResult, alloc: Allocator) void {
        for (self.columns) |col| alloc.free(col);
        alloc.free(self.columns);
        for (self.rows) |row| {
            for (row) |cell| {
                switch (cell) {
                    .text => |s| alloc.free(s),
                    .blob => |b| alloc.free(b),
                    .null_val, .integer, .float => {},
                }
            }
            alloc.free(row);
        }
        alloc.free(self.rows);
    }
};

pub const Db = struct {
    handle: *c.sqlite3,

    pub fn openReadOnly(alloc: Allocator, repo_path: []const u8) !Db {
        const path_z = try alloc.dupeSentinel(u8, repo_path, 0);
        defer alloc.free(path_z);

        var db: ?*c.sqlite3 = null;
        const flags = c.SQLITE_OPEN_READONLY | c.SQLITE_OPEN_NOMUTEX;
        const rc = c.sqlite3_open_v2(path_z.ptr, &db, flags, null);
        if (rc != c.SQLITE_OK) {
            if (db) |d| _ = c.sqlite3_close(d);
            return mapSqliteOpenError(rc);
        }
        const handle = db orelse return error.SqliteOpenFailed;
        errdefer _ = c.sqlite3_close(handle);

        _ = c.sqlite3_busy_timeout(handle, busy_timeout_ms);
        return .{ .handle = handle };
    }

    pub fn close(self: *Db) void {
        _ = c.sqlite3_close(self.handle);
    }

    /// Resolve a revision, branch, tag, or `"tip"` to its full check-in UUID.
    /// Equivalent to `fossil whatis --type ci <rev_or_branch>`.
    pub fn fullRevision(self: *Db, alloc: Allocator, rev_or_branch: []const u8) ![]u8 {
        const resolved = try self.resolveCheckin(alloc, rev_or_branch);
        return resolved.uuid;
    }

    pub fn tryFullRevision(self: *Db, alloc: Allocator, rev_or_branch: []const u8) !?[]u8 {
        const resolved = self.resolveCheckin(alloc, rev_or_branch) catch |err| switch (err) {
            error.RevisionNotFound => return null,
            else => return err,
        };
        return resolved.uuid;
    }

    /// Return the active Fossil branch name for a check-in UUID (e.g. `"trunk"`
    /// or `"task/<id>"`), or null if no active branch tag is recorded.
    pub fn branchForCheckin(self: *Db, alloc: Allocator, uuid: []const u8) !?[]u8 {
        const rid = (try self.findRidByExactUuid(uuid)) orelse return null;
        const sql =
            "SELECT tx.value FROM tagxref tx " ++
            "JOIN tag t ON t.tagid = tx.tagid " ++
            "WHERE tx.rid = ?1 AND t.tagname = 'branch' AND tx.tagtype > 0 " ++
            "ORDER BY tx.mtime DESC LIMIT 1;";
        var stmt: ?*c.sqlite3_stmt = null;
        if (c.sqlite3_prepare_v2(self.handle, sql.ptr, @intCast(sql.len), &stmt, null) != c.SQLITE_OK) {
            return error.SqlitePrepareFailed;
        }
        const prepared = stmt orelse return error.SqlitePrepareFailed;
        defer _ = c.sqlite3_finalize(prepared);
        if (c.sqlite3_bind_int64(prepared, 1, rid) != c.SQLITE_OK) return error.SqliteBindFailed;
        const rc = c.sqlite3_step(prepared);
        if (rc == c.SQLITE_DONE) return null;
        if (rc != c.SQLITE_ROW) return error.SqliteStepFailed;
        if (c.sqlite3_column_type(prepared, 0) != c.SQLITE_TEXT) return null;
        const ptr = c.sqlite3_column_text(prepared, 0) orelse return null;
        const len: usize = @intCast(@max(c.sqlite3_column_bytes(prepared, 0), 0));
        if (len == 0) return null;
        return try alloc.dupe(u8, ptr[0..len]);
    }

    pub fn readResolvedManifest(self: *Db, alloc: Allocator, rev_or_branch: []const u8) ![]const fossil_manifest.File {
        var arena_state = std.heap.ArenaAllocator.init(std.heap.page_allocator);
        defer arena_state.deinit();
        const arena = arena_state.allocator();

        const checkin_ref = try self.resolveCheckin(arena, rev_or_branch);
        const manifest_bytes = try self.reconstructRid(arena, checkin_ref.rid);
        const parsed = try fossil_manifest.parse(arena, manifest_bytes);

        const files = if (parsed.baseline) |baseline_uuid| blk: {
            const baseline_rid = (try self.findRidByExactUuid(baseline_uuid)) orelse return error.MissingBaselineManifest;
            const baseline_bytes = try self.reconstructRid(arena, baseline_rid);
            const baseline_manifest = try fossil_manifest.parse(arena, baseline_bytes);
            break :blk try fossil_manifest.resolve(arena, baseline_manifest, parsed);
        } else parsed.files;

        const out = try alloc.alloc(fossil_manifest.File, files.len);
        var initialized: usize = 0;
        errdefer {
            for (out[0..initialized]) |f| {
                alloc.free(f.path);
                if (f.artifact) |a| alloc.free(a);
            }
            alloc.free(out);
        }
        for (files, 0..) |f, i| {
            out[i] = .{
                .path = try alloc.dupe(u8, f.path),
                .artifact = if (f.artifact) |a| try alloc.dupe(u8, a) else null,
                .mode = f.mode,
            };
            initialized += 1;
        }
        return out;
    }

    pub fn readArtifactByUuid(self: *Db, alloc: Allocator, uuid: []const u8) ![]u8 {
        const rid = (try self.findRidByUuidOrPrefix40(uuid)) orelse return error.MissingArtifact;
        return self.reconstructRid(alloc, rid);
    }

    pub const RevisionIndex = struct {
        db: *Db,
        artifacts: std.StringHashMap([]const u8),

        pub fn readFile(self: *const RevisionIndex, alloc: Allocator, file_path: []const u8) ![]u8 {
            const artifact_uuid = self.artifacts.get(file_path) orelse return error.FileNotFoundInRevision;
            const artifact_rid = (try self.db.findRidByExactUuid(artifact_uuid)) orelse return error.MissingArtifact;
            const content = try self.db.reconstructRid(alloc, artifact_rid);
            errdefer alloc.free(content);
            try fossil_manifest.verifyObject(artifact_uuid, content);
            return content;
        }
    };

    /// Parse and resolve the manifest for `rev_or_branch` once in `arena` so
    /// multi-file batch verifiers do not re-parse large branch manifests per file.
    pub fn indexRevision(self: *Db, arena: Allocator, rev_or_branch: []const u8) !RevisionIndex {
        const checkin_ref = try self.resolveCheckin(arena, rev_or_branch);
        const manifest_bytes = try self.reconstructRid(arena, checkin_ref.rid);
        const parsed = try fossil_manifest.parse(arena, manifest_bytes);

        const files = if (parsed.baseline) |baseline_uuid| blk: {
            const baseline_rid = (try self.findRidByExactUuid(baseline_uuid)) orelse return error.MissingBaselineManifest;
            const baseline_bytes = try self.reconstructRid(arena, baseline_rid);
            const baseline_manifest = try fossil_manifest.parse(arena, baseline_bytes);
            break :blk try fossil_manifest.resolve(arena, baseline_manifest, parsed);
        } else parsed.files;

        var artifacts = std.StringHashMap([]const u8).init(arena);
        try artifacts.ensureTotalCapacity(@intCast(files.len));
        for (files) |file| {
            const artifact_uuid = file.artifact orelse return error.InvalidFossilManifest;
            try artifacts.put(file.path, artifact_uuid);
        }
        return .{ .db = self, .artifacts = artifacts };
    }

    const RawManifestFileLookup = union(enum) {
        found: []const u8,
        deleted,
        not_present,
    };

    fn rawManifestCards(raw: []const u8) ?[]const u8 {
        if (!std.mem.startsWith(u8, raw, "-----BEGIN PGP SIGNED MESSAGE-----\n")) return raw;
        const header_end = std.mem.find(u8, raw, "\n\n") orelse return null;
        const payload = raw[header_end + 2 ..];
        const sig_end = std.mem.find(u8, payload, "-----BEGIN PGP SIGNATURE-----") orelse return null;
        return payload[0..sig_end];
    }

    fn rawManifestBaseline(raw: []const u8) ?[]const u8 {
        const body = rawManifestCards(raw) orelse return null;
        var lines = std.mem.splitScalar(u8, body, '\n');
        while (lines.next()) |line| {
            if (line.len == 0) continue;
            if (line.len >= 3 and line[0] == 'B' and line[1] == ' ') {
                const candidate = line[2..];
                if (fossil_manifest.validHash(candidate)) return candidate;
            }
            // B-cards always precede all other cards in Fossil manifests.
            return null;
        }
        return null;
    }

    fn scanRawManifestForPath(raw: []const u8, file_path: []const u8) ?RawManifestFileLookup {
        const body = rawManifestCards(raw) orelse return null;
        var lines = std.mem.splitScalar(u8, body, '\n');
        while (lines.next()) |line| {
            if (line.len < 3 or line[0] != 'F' or line[1] != ' ') continue;
            var words = std.mem.tokenizeScalar(u8, line[2..], ' ');
            const raw_name = words.next() orelse return null;
            var decoded_buf: [std.Io.Dir.max_path_bytes]u8 = undefined;
            const entry_path = if (std.mem.findScalar(u8, raw_name, '\\') == null)
                raw_name
            else blk: {
                var len: usize = 0;
                var idx: usize = 0;
                while (idx < raw_name.len) : (idx += 1) {
                    if (len >= decoded_buf.len) return null;
                    if (raw_name[idx] == '\\') {
                        idx += 1;
                        if (idx >= raw_name.len or raw_name[idx] != 's') return null;
                        decoded_buf[len] = ' ';
                    } else {
                        decoded_buf[len] = raw_name[idx];
                    }
                    len += 1;
                }
                break :blk decoded_buf[0..len];
            };
            if (!std.mem.eql(u8, entry_path, file_path)) continue;
            const art_hash = words.next() orelse return .deleted;
            if (!fossil_manifest.validHash(art_hash)) return null;
            return .{ .found = art_hash };
        }
        return .not_present;
    }

    /// Reconstruct and return the raw bytes of `file_path` at `rev_or_branch`.
    /// Equivalent to `fossil cat -r <rev_or_branch> <file_path>`.
    pub fn readFileAtRevision(
        self: *Db,
        alloc: Allocator,
        rev_or_branch: []const u8,
        file_path: []const u8,
    ) ![]u8 {
        var arena_state = std.heap.ArenaAllocator.init(std.heap.page_allocator);
        defer arena_state.deinit();
        const arena = arena_state.allocator();

        const checkin_ref = try self.resolveCheckin(arena, rev_or_branch);
        const manifest_bytes = try self.reconstructRid(arena, checkin_ref.rid);
        if (scanRawManifestForPath(manifest_bytes, file_path)) |lookup| {
            const artifact_uuid: []const u8 = switch (lookup) {
                .found => |uuid| uuid,
                .deleted => return error.FileNotFoundInRevision,
                .not_present => blk: {
                    const baseline_uuid = rawManifestBaseline(manifest_bytes) orelse return error.FileNotFoundInRevision;
                    const baseline_rid = (try self.findRidByExactUuid(baseline_uuid)) orelse return error.MissingBaselineManifest;
                    const baseline_bytes = try self.reconstructRid(arena, baseline_rid);
                    const base_lookup = scanRawManifestForPath(baseline_bytes, file_path) orelse {
                        const rev_index = try self.indexRevision(arena, rev_or_branch);
                        return rev_index.readFile(alloc, file_path);
                    };
                    break :blk switch (base_lookup) {
                        .found => |uuid| uuid,
                        .deleted, .not_present => return error.FileNotFoundInRevision,
                    };
                },
            };
            const artifact_rid = (try self.findRidByExactUuid(artifact_uuid)) orelse return error.MissingArtifact;
            const content = try self.reconstructRid(alloc, artifact_rid);
            errdefer alloc.free(content);
            try fossil_manifest.verifyObject(artifact_uuid, content);
            return content;
        }
        const rev_index = try self.indexRevision(arena, rev_or_branch);
        return rev_index.readFile(alloc, file_path);
    }

    /// Execute a read-only SQL query against the Fossil SQLite database.
    pub fn queryReadOnly(self: *Db, alloc: Allocator, sql: []const u8) !QueryResult {
        const sql_z = try alloc.dupeSentinel(u8, sql, 0);
        defer alloc.free(sql_z);

        var stmt: ?*c.sqlite3_stmt = null;
        const rc = c.sqlite3_prepare_v2(self.handle, sql_z.ptr, @intCast(sql_z.len), &stmt, null);
        if (rc != c.SQLITE_OK) return error.SqlitePrepareFailed;
        const prepared = stmt orelse return error.SqlitePrepareFailed;
        defer _ = c.sqlite3_finalize(prepared);

        // Enforce read-only statement semantics even if caller passes unexpected SQL.
        if (c.sqlite3_stmt_readonly(prepared) == 0) return error.SqliteWriteNotAllowed;

        const col_count_i = c.sqlite3_column_count(prepared);
        const col_count: usize = @intCast(@max(col_count_i, 0));
        const columns = try alloc.alloc([]const u8, col_count);
        var cols_initialized: usize = 0;
        errdefer {
            for (columns[0..cols_initialized]) |col| alloc.free(col);
            alloc.free(columns);
        }
        for (0..col_count) |i| {
            const name_ptr = c.sqlite3_column_name(prepared, @intCast(i));
            const name: []const u8 = if (name_ptr) |p| std.mem.span(p) else "";
            columns[i] = try alloc.dupe(u8, name);
            cols_initialized += 1;
        }

        var rows: std.ArrayList([]const Value) = .empty;
        errdefer {
            for (rows.items) |row| {
                for (row) |cell| switch (cell) {
                    .text => |s| alloc.free(s),
                    .blob => |b| alloc.free(b),
                    .null_val, .integer, .float => {},
                };
                alloc.free(row);
            }
            rows.deinit(alloc);
        }

        while (true) {
            const step_rc = c.sqlite3_step(prepared);
            if (step_rc == c.SQLITE_DONE) break;
            if (step_rc != c.SQLITE_ROW) return mapSqliteStepError(step_rc);

            const row = try alloc.alloc(Value, col_count);
            var cells_initialized: usize = 0;
            errdefer {
                for (row[0..cells_initialized]) |cell| switch (cell) {
                    .text => |s| alloc.free(s),
                    .blob => |b| alloc.free(b),
                    .null_val, .integer, .float => {},
                };
                alloc.free(row);
            }

            for (0..col_count) |i| {
                const col_idx: c_int = @intCast(i);
                const col_type = c.sqlite3_column_type(prepared, col_idx);
                row[i] = switch (col_type) {
                    c.SQLITE_NULL => .null_val,
                    c.SQLITE_INTEGER => .{ .integer = c.sqlite3_column_int64(prepared, col_idx) },
                    c.SQLITE_FLOAT => .{ .float = c.sqlite3_column_double(prepared, col_idx) },
                    c.SQLITE_TEXT => blk: {
                        const ptr = c.sqlite3_column_text(prepared, col_idx);
                        const len: usize = @intCast(@max(c.sqlite3_column_bytes(prepared, col_idx), 0));
                        const slice = if (ptr != null and len > 0) ptr.?[0..len] else "";
                        break :blk .{ .text = try alloc.dupe(u8, slice) };
                    },
                    c.SQLITE_BLOB => blk: {
                        const ptr: ?[*]const u8 = @ptrCast(c.sqlite3_column_blob(prepared, col_idx));
                        const len: usize = @intCast(@max(c.sqlite3_column_bytes(prepared, col_idx), 0));
                        const slice = if (ptr != null and len > 0) ptr.?[0..len] else "";
                        break :blk .{ .blob = try alloc.dupe(u8, slice) };
                    },
                    else => .null_val,
                };
                cells_initialized += 1;
            }
            try rows.append(alloc, row);
        }

        return .{
            .columns = columns,
            .rows = try rows.toOwnedSlice(alloc),
        };
    }

    const CheckinRef = struct {
        rid: i64,
        uuid: []u8,
    };

    fn resolveCheckin(self: *Db, alloc: Allocator, rev_or_branch: []const u8) !CheckinRef {
        if (rev_or_branch.len == 0) return error.InvalidRevision;

        if (std.mem.eql(u8, rev_or_branch, "tip")) {
            return (try self.querySingleCheckin(
                alloc,
                "SELECT blob.rid, blob.uuid FROM event JOIN blob ON blob.rid = event.objid " ++
                    "WHERE event.type = 'ci' ORDER BY event.mtime DESC, event.objid DESC LIMIT 1;",
                null,
            )) orelse error.RevisionNotFound;
        }

        if (isHexPrefix(rev_or_branch)) {
            if (rev_or_branch.len == 40 or rev_or_branch.len == 64) {
                if (try self.querySingleCheckin(
                    alloc,
                    "SELECT blob.rid, blob.uuid FROM blob JOIN event ON event.objid = blob.rid " ++
                        "WHERE event.type = 'ci' AND (blob.uuid = ?1 OR (length(?1) = 40 AND length(blob.uuid) = 64 AND substr(blob.uuid, 1, 40) = ?1)) LIMIT 2;",
                    rev_or_branch,
                )) |found| return found;
            } else {
                const pattern = try alloc.print("{s}%", .{rev_or_branch});
                defer alloc.free(pattern);
                if (try self.queryUniqueCheckinByPrefix(alloc, pattern)) |found| return found;
            }
        }

        const sym_tag = if (std.mem.startsWith(u8, rev_or_branch, "sym-"))
            try alloc.dupe(u8, rev_or_branch)
        else
            try alloc.print("sym-{s}", .{rev_or_branch});
        defer alloc.free(sym_tag);

        return (try self.querySingleCheckin(
            alloc,
            "SELECT blob.rid, blob.uuid " ++
                "FROM tag " ++
                "JOIN tagxref ON tagxref.tagid = tag.tagid " ++
                "JOIN event ON event.objid = tagxref.rid AND event.type = 'ci' " ++
                "JOIN blob ON blob.rid = tagxref.rid " ++
                "WHERE tag.tagname = ?1 AND tagxref.tagtype > 0 " ++
                "ORDER BY event.mtime DESC, tagxref.rid DESC LIMIT 1;",
            sym_tag,
        )) orelse error.RevisionNotFound;
    }

    fn querySingleCheckin(self: *Db, alloc: Allocator, sql: [:0]const u8, param: ?[]const u8) !?CheckinRef {
        var stmt: ?*c.sqlite3_stmt = null;
        if (c.sqlite3_prepare_v2(self.handle, sql.ptr, @intCast(sql.len), &stmt, null) != c.SQLITE_OK) {
            return error.SqlitePrepareFailed;
        }
        const prepared = stmt orelse return error.SqlitePrepareFailed;
        defer _ = c.sqlite3_finalize(prepared);

        if (param) |p| {
            if (c.sqlite3_bind_text(prepared, 1, p.ptr, @intCast(p.len), c.SQLITE_STATIC) != c.SQLITE_OK) {
                return error.SqliteBindFailed;
            }
        }

        const rc = c.sqlite3_step(prepared);
        if (rc == c.SQLITE_DONE) return null;
        if (rc != c.SQLITE_ROW) return mapSqliteStepError(rc);

        const rid = c.sqlite3_column_int64(prepared, 0);
        const uuid_ptr = c.sqlite3_column_text(prepared, 1);
        const uuid_len: usize = @intCast(@max(c.sqlite3_column_bytes(prepared, 1), 0));
        if (uuid_ptr == null or uuid_len == 0) return error.InvalidFossilDatabase;
        return .{
            .rid = rid,
            .uuid = try alloc.dupe(u8, uuid_ptr.?[0..uuid_len]),
        };
    }

    fn queryUniqueCheckinByPrefix(self: *Db, alloc: Allocator, like_pattern: []const u8) !?CheckinRef {
        const sql: [:0]const u8 =
            "SELECT blob.rid, blob.uuid FROM blob JOIN event ON event.objid = blob.rid " ++
            "WHERE event.type = 'ci' AND blob.uuid LIKE ?1 LIMIT 2;";
        var stmt: ?*c.sqlite3_stmt = null;
        if (c.sqlite3_prepare_v2(self.handle, sql.ptr, @intCast(sql.len), &stmt, null) != c.SQLITE_OK) {
            return error.SqlitePrepareFailed;
        }
        const prepared = stmt orelse return error.SqlitePrepareFailed;
        defer _ = c.sqlite3_finalize(prepared);

        if (c.sqlite3_bind_text(prepared, 1, like_pattern.ptr, @intCast(like_pattern.len), c.SQLITE_STATIC) != c.SQLITE_OK) {
            return error.SqliteBindFailed;
        }

        const rc1 = c.sqlite3_step(prepared);
        if (rc1 == c.SQLITE_DONE) return null;
        if (rc1 != c.SQLITE_ROW) return mapSqliteStepError(rc1);

        const rid = c.sqlite3_column_int64(prepared, 0);
        const uuid_ptr = c.sqlite3_column_text(prepared, 1);
        const uuid_len: usize = @intCast(@max(c.sqlite3_column_bytes(prepared, 1), 0));
        if (uuid_ptr == null or uuid_len == 0) return error.InvalidFossilDatabase;
        const uuid_copy = try alloc.dupe(u8, uuid_ptr.?[0..uuid_len]);
        errdefer alloc.free(uuid_copy);

        const rc2 = c.sqlite3_step(prepared);
        if (rc2 == c.SQLITE_ROW) {
            alloc.free(uuid_copy);
            return error.AmbiguousRevision;
        }
        if (rc2 != c.SQLITE_DONE) return mapSqliteStepError(rc2);

        return .{ .rid = rid, .uuid = uuid_copy };
    }

    pub fn findRidByExactUuid(self: *Db, uuid: []const u8) !?i64 {
        const sql: [:0]const u8 = "SELECT rid FROM blob WHERE uuid = ?1 LIMIT 1;";
        var stmt: ?*c.sqlite3_stmt = null;
        if (c.sqlite3_prepare_v2(self.handle, sql.ptr, @intCast(sql.len), &stmt, null) != c.SQLITE_OK) {
            return error.SqlitePrepareFailed;
        }
        const prepared = stmt orelse return error.SqlitePrepareFailed;
        defer _ = c.sqlite3_finalize(prepared);

        if (c.sqlite3_bind_text(prepared, 1, uuid.ptr, @intCast(uuid.len), c.SQLITE_STATIC) != c.SQLITE_OK) {
            return error.SqliteBindFailed;
        }

        const rc = c.sqlite3_step(prepared);
        if (rc == c.SQLITE_DONE) return null;
        if (rc != c.SQLITE_ROW) return mapSqliteStepError(rc);
        return c.sqlite3_column_int64(prepared, 0);
    }

    fn findRidByUuidOrPrefix40(self: *Db, uuid: []const u8) !?i64 {
        if (try self.findRidByExactUuid(uuid)) |rid| return rid;
        if (uuid.len != 40) return null;
        const sql: [:0]const u8 = "SELECT rid FROM blob WHERE length(uuid) = 64 AND substr(uuid, 1, 40) = ?1 LIMIT 2;";
        var stmt: ?*c.sqlite3_stmt = null;
        if (c.sqlite3_prepare_v2(self.handle, sql.ptr, @intCast(sql.len), &stmt, null) != c.SQLITE_OK) {
            return error.SqlitePrepareFailed;
        }
        const prepared = stmt orelse return error.SqlitePrepareFailed;
        defer _ = c.sqlite3_finalize(prepared);

        if (c.sqlite3_bind_text(prepared, 1, uuid.ptr, @intCast(uuid.len), c.SQLITE_STATIC) != c.SQLITE_OK) {
            return error.SqliteBindFailed;
        }
        const rc1 = c.sqlite3_step(prepared);
        if (rc1 == c.SQLITE_DONE) return null;
        if (rc1 != c.SQLITE_ROW) return mapSqliteStepError(rc1);
        const rid = c.sqlite3_column_int64(prepared, 0);
        const rc2 = c.sqlite3_step(prepared);
        if (rc2 == c.SQLITE_ROW) return error.AmbiguousRevision;
        if (rc2 != c.SQLITE_DONE) return mapSqliteStepError(rc2);
        return rid;
    }

    /// Reconstruct the uncompressed, un-deltified artifact bytes for `rid`.
    pub fn reconstructRid(self: *Db, alloc: Allocator, rid: i64) ![]u8 {
        const first_src_rid = try self.findDeltaSource(rid);
        if (first_src_rid == null) {
            return self.readAndInflateBlob(alloc, rid);
        }

        var delta_arena = std.heap.ArenaAllocator.init(std.heap.page_allocator);
        defer delta_arena.deinit();
        const d_alloc = delta_arena.allocator();

        var chain: std.ArrayList(DeltaLink) = .empty;
        var seen_rids = std.AutoHashMap(i64, void).init(d_alloc);

        const first_inflated = try self.readAndInflateBlob(d_alloc, rid);
        try seen_rids.put(rid, {});
        try chain.append(d_alloc, .{ .rid = rid, .inflated = first_inflated });

        var current_rid = first_src_rid.?;
        while (true) {
            if (chain.items.len >= max_delta_chain_depth) return error.DeltaChainTooDeep;
            const seen_slot = try seen_rids.getOrPut(current_rid);
            if (seen_slot.found_existing) return error.DeltaCycleDetected;

            const raw_inflated = try self.readAndInflateBlob(d_alloc, current_rid);
            const src_rid = try self.findDeltaSource(current_rid);
            try chain.append(d_alloc, .{ .rid = current_rid, .inflated = raw_inflated });

            if (src_rid) |next_rid| {
                current_rid = next_rid;
            } else {
                break;
            }
        }

        // Base artifact is at the end of `chain`. Ping-pong intermediate delta
        // buffers in `page_allocator` so arena callers retain only the final slice.
        var current_bytes: []const u8 = chain.items[chain.items.len - 1].inflated;
        var owned_current: ?[]u8 = null;
        defer if (owned_current) |buf| std.heap.page_allocator.free(buf);

        var idx: usize = chain.items.len - 1;
        while (idx > 1) {
            idx -= 1;
            const next_bytes = try applyFossilDelta(std.heap.page_allocator, current_bytes, chain.items[idx].inflated);
            if (owned_current) |prev| std.heap.page_allocator.free(prev);
            owned_current = next_bytes;
            current_bytes = next_bytes;
        }

        return applyFossilDelta(alloc, current_bytes, chain.items[0].inflated);
    }

    const DeltaLink = struct {
        rid: i64,
        inflated: []u8,
    };

    fn findDeltaSource(self: *Db, rid: i64) !?i64 {
        const sql: [:0]const u8 = "SELECT srcid FROM delta WHERE rid = ?1 LIMIT 1;";
        var stmt: ?*c.sqlite3_stmt = null;
        if (c.sqlite3_prepare_v2(self.handle, sql.ptr, @intCast(sql.len), &stmt, null) != c.SQLITE_OK) {
            return error.SqlitePrepareFailed;
        }
        const prepared = stmt orelse return error.SqlitePrepareFailed;
        defer _ = c.sqlite3_finalize(prepared);

        if (c.sqlite3_bind_int64(prepared, 1, rid) != c.SQLITE_OK) {
            return error.SqliteBindFailed;
        }

        const rc = c.sqlite3_step(prepared);
        if (rc == c.SQLITE_DONE) return null;
        if (rc != c.SQLITE_ROW) return mapSqliteStepError(rc);
        return c.sqlite3_column_int64(prepared, 0);
    }

    fn readAndInflateBlob(self: *Db, alloc: Allocator, rid: i64) ![]u8 {
        const sql: [:0]const u8 = "SELECT size, content FROM blob WHERE rid = ?1 LIMIT 1;";
        var stmt: ?*c.sqlite3_stmt = null;
        if (c.sqlite3_prepare_v2(self.handle, sql.ptr, @intCast(sql.len), &stmt, null) != c.SQLITE_OK) {
            return error.SqlitePrepareFailed;
        }
        const prepared = stmt orelse return error.SqlitePrepareFailed;
        defer _ = c.sqlite3_finalize(prepared);

        if (c.sqlite3_bind_int64(prepared, 1, rid) != c.SQLITE_OK) {
            return error.SqliteBindFailed;
        }

        const rc = c.sqlite3_step(prepared);
        if (rc == c.SQLITE_DONE) return error.MissingArtifact;
        if (rc != c.SQLITE_ROW) return mapSqliteStepError(rc);

        const declared_size = c.sqlite3_column_int64(prepared, 0);
        if (declared_size < 0) return error.MissingBlobContent;
        if (c.sqlite3_column_type(prepared, 1) != c.SQLITE_BLOB) return error.MissingBlobContent;

        const ptr: ?[*]const u8 = @ptrCast(c.sqlite3_column_blob(prepared, 1));
        const len: usize = @intCast(@max(c.sqlite3_column_bytes(prepared, 1), 0));
        if (ptr == null or len < 4) return error.MissingBlobContent;
        const compressed = ptr.?[0..len];

        return inflateFossilBlob(alloc, compressed);
    }
};

/// Enable WAL journal mode on the Fossil SQLite database via a short-lived
/// read-write connection.
pub fn enableWalMode(alloc: Allocator, repo_path: []const u8) !void {
    const path_z = try alloc.dupeSentinel(u8, repo_path, 0);
    defer alloc.free(path_z);

    var db: ?*c.sqlite3 = null;
    const flags = c.SQLITE_OPEN_READWRITE | c.SQLITE_OPEN_NOMUTEX;
    const rc = c.sqlite3_open_v2(path_z.ptr, &db, flags, null);
    if (rc != c.SQLITE_OK) {
        if (db) |d| _ = c.sqlite3_close(d);
        return mapSqliteOpenError(rc);
    }
    const handle = db orelse return error.SqliteOpenFailed;
    defer _ = c.sqlite3_close(handle);

    _ = c.sqlite3_busy_timeout(handle, busy_timeout_ms);

    const sql: [:0]const u8 = "PRAGMA journal_mode=WAL;";
    var stmt: ?*c.sqlite3_stmt = null;
    if (c.sqlite3_prepare_v2(handle, sql.ptr, @intCast(sql.len), &stmt, null) != c.SQLITE_OK) {
        return error.SqlitePrepareFailed;
    }
    const prepared = stmt orelse return error.SqlitePrepareFailed;
    defer _ = c.sqlite3_finalize(prepared);

    const step_rc = c.sqlite3_step(prepared);
    if (step_rc != c.SQLITE_ROW and step_rc != c.SQLITE_DONE) {
        return mapSqliteStepError(step_rc);
    }
}

/// Disable Fossil's legacy whole-repository MD5 R-card checksum scan
/// (`repo-cksum=off`) on a repository. Individual artifacts and check-in
/// manifests remain verified by Fossil's SHA3-256 content hashes and Z-cards.
pub fn disableRepoChecksum(alloc: Allocator, repo_path: []const u8) !void {
    const path_z = try alloc.dupeSentinel(u8, repo_path, 0);
    defer alloc.free(path_z);

    var db: ?*c.sqlite3 = null;
    const flags = c.SQLITE_OPEN_READWRITE | c.SQLITE_OPEN_NOMUTEX;
    const rc = c.sqlite3_open_v2(path_z.ptr, &db, flags, null);
    if (rc != c.SQLITE_OK) {
        if (db) |d| _ = c.sqlite3_close(d);
        return mapSqliteOpenError(rc);
    }
    const handle = db orelse return error.SqliteOpenFailed;
    defer _ = c.sqlite3_close(handle);

    _ = c.sqlite3_busy_timeout(handle, busy_timeout_ms);

    const sql: [:0]const u8 = "INSERT OR REPLACE INTO config(name, value, mtime) VALUES('repo-cksum', 'off', CAST(strftime('%s','now') AS INTEGER));";
    var stmt: ?*c.sqlite3_stmt = null;
    if (c.sqlite3_prepare_v2(handle, sql.ptr, @intCast(sql.len), &stmt, null) != c.SQLITE_OK) {
        return error.SqlitePrepareFailed;
    }
    const prepared = stmt orelse return error.SqlitePrepareFailed;
    defer _ = c.sqlite3_finalize(prepared);

    const step_rc = c.sqlite3_step(prepared);
    if (step_rc != c.SQLITE_ROW and step_rc != c.SQLITE_DONE) {
        return mapSqliteStepError(step_rc);
    }
}

/// Convenience wrapper for `Db.openReadOnly` + `fullRevision`.
pub fn fullRevision(alloc: Allocator, repo_path: []const u8, rev_or_branch: []const u8) ![]u8 {
    var db = try Db.openReadOnly(alloc, repo_path);
    defer db.close();
    return db.fullRevision(alloc, rev_or_branch);
}

/// Convenience wrapper for `Db.openReadOnly` + `readFileAtRevision`.
pub fn readFileAtRevision(
    alloc: Allocator,
    repo_path: []const u8,
    rev_or_branch: []const u8,
    file_path: []const u8,
) ![]u8 {
    var db = try Db.openReadOnly(alloc, repo_path);
    defer db.close();
    return db.readFileAtRevision(alloc, rev_or_branch, file_path);
}

/// Convenience wrapper for `Db.openReadOnly` + `queryReadOnly`.
pub fn queryReadOnly(alloc: Allocator, repo_path: []const u8, sql: []const u8) !QueryResult {
    var db = try Db.openReadOnly(alloc, repo_path);
    defer db.close();
    return db.queryReadOnly(alloc, sql);
}

pub const CheckoutState = struct {
    repository: []u8,
    checkout_hash: ?[]u8 = null,
    has_pending_merge: bool = false,
    has_staged_changes: bool = false,
    /// True when `vfile` has staged additions (`rid = 0`), staged deletions
    /// (`deleted != 0`), or merge/conflict flags (`chnged > 1`). Ignores
    /// `chnged = 1`, which Fossil sets on unmaterialized tracked files during
    /// partial commits in `--keep` sparse checkouts.
    has_sparse_mutations: bool = false,

    pub fn deinit(self: CheckoutState, alloc: Allocator) void {
        alloc.free(self.repository);
        if (self.checkout_hash) |h| alloc.free(h);
    }
};

/// Read Fossil checkout database metadata (`.fslckout` or `_FOSSIL_`) directly
/// via `SQLITE_OPEN_READONLY` without spawning `fossil info` or `fossil whatis`.
/// Caller owns returned slices via `CheckoutState.deinit`.
pub fn readCheckoutState(alloc: Allocator, db_path: []const u8) !CheckoutState {
    var db = try Db.openReadOnly(alloc, db_path);
    defer db.close();

    const vvar = try db.queryReadOnly(alloc, "SELECT name, CAST(value AS TEXT) FROM vvar WHERE name IN ('repository', 'checkout-hash');");
    defer vvar.deinit(alloc);

    var repository: ?[]u8 = null;
    errdefer if (repository) |r| alloc.free(r);
    var checkout_hash: ?[]u8 = null;
    errdefer if (checkout_hash) |h| alloc.free(h);

    for (vvar.rows) |row| {
        if (row.len < 2 or row[0] != .text or row[1] != .text) continue;
        if (std.mem.eql(u8, row[0].text, "repository")) {
            if (repository) |prev| alloc.free(prev);
            repository = try alloc.dupe(u8, row[1].text);
        } else if (std.mem.eql(u8, row[0].text, "checkout-hash")) {
            if (checkout_hash) |prev| alloc.free(prev);
            checkout_hash = try alloc.dupe(u8, row[1].text);
        }
    }
    const repo = repository orelse return error.InvalidFossilDatabase;

    const vmerge = try db.queryReadOnly(alloc, "SELECT COUNT(*) FROM vmerge;");
    defer vmerge.deinit(alloc);
    const has_pending_merge = vmerge.rows.len > 0 and vmerge.rows[0].len > 0 and vmerge.rows[0][0] == .integer and vmerge.rows[0][0].integer > 0;

    const vfile = try db.queryReadOnly(alloc, "SELECT COUNT(*), COALESCE(SUM(CASE WHEN deleted != 0 OR rid = 0 OR chnged > 1 THEN 1 ELSE 0 END), 0) FROM vfile WHERE chnged != 0 OR deleted != 0 OR rid = 0;");
    defer vfile.deinit(alloc);
    const has_staged_changes = vfile.rows.len > 0 and vfile.rows[0].len > 0 and vfile.rows[0][0] == .integer and vfile.rows[0][0].integer > 0;
    const has_sparse_mutations = vfile.rows.len > 0 and vfile.rows[0].len > 1 and vfile.rows[0][1] == .integer and vfile.rows[0][1].integer > 0;

    return .{
        .repository = repo,
        .checkout_hash = checkout_hash,
        .has_pending_merge = has_pending_merge,
        .has_staged_changes = has_staged_changes,
        .has_sparse_mutations = has_sparse_mutations,
    };
}

pub const BundleEntry = struct {
    uuid: []const u8,
    notes: []const u8,
    bytes: []const u8,
};

/// Encode `raw` into Fossil's native compressed blob format: a 4-byte
/// big-endian uncompressed length prefix followed by a valid RFC 1950 zlib
/// stream (using RFC 1951 stored deflate blocks and Adler-32 checksum).
/// Caller owns the returned slice.
pub fn compressFossilBlob(alloc: Allocator, raw: []const u8) ![]u8 {
    if (raw.len > max_artifact_bytes) return error.ArtifactTooLarge;
    const max_block: usize = 65535;
    const block_count: usize = if (raw.len == 0) 1 else @divCeil(raw.len, max_block);
    const total_len: usize = 4 + 2 + raw.len + (block_count * 5) + 4;
    var out = try alloc.alloc(u8, total_len);
    errdefer alloc.free(out);

    std.mem.writeInt(u32, out[0..4], @intCast(raw.len), .big);
    // Zlib header: CMF=0x78 (deflate, 32K window), FLG=0x01 (check bits valid).
    out[4] = 0x78;
    out[5] = 0x01;

    var pos: usize = 6;
    const adler = std.hash.Adler32.hash(raw);
    if (raw.len == 0) {
        out[pos] = 0x01; // BFINAL=1, BTYPE=00 (stored)
        std.mem.writeInt(u16, out[pos + 1 ..][0..2], 0, .little);
        std.mem.writeInt(u16, out[pos + 3 ..][0..2], 0xFFFF, .little);
        pos += 5;
    } else {
        var offset: usize = 0;
        while (offset < raw.len) {
            const chunk_len: usize = @min(raw.len - offset, max_block);
            const is_final = offset + chunk_len == raw.len;
            const len16: u16 = @intCast(chunk_len);
            out[pos] = if (is_final) 0x01 else 0x00;
            std.mem.writeInt(u16, out[pos + 1 ..][0..2], len16, .little);
            std.mem.writeInt(u16, out[pos + 3 ..][0..2], ~len16, .little);
            pos += 5;
            @memcpy(out[pos .. pos + chunk_len], raw[offset .. offset + chunk_len]);
            pos += chunk_len;
            offset += chunk_len;
        }
    }
    std.mem.writeInt(u32, out[pos..][0..4], adler, .big);
    return out;
}

/// Write a standalone Fossil bundle SQLite file (`bconfig` + `bblob`) carrying
/// SHA3-256 artifact entries for atomic import via `fossil bundle import --publish --force`.
pub fn writeFossilBundle(alloc: Allocator, bundle_path: []const u8, entries: []const BundleEntry) !void {
    const z_path = try alloc.dupeSentinel(u8, bundle_path, 0);
    defer alloc.free(z_path);

    var raw_db: ?*c.sqlite3 = null;
    const flags = c.SQLITE_OPEN_READWRITE | c.SQLITE_OPEN_CREATE | c.SQLITE_OPEN_NOMUTEX;
    const rc = c.sqlite3_open_v2(z_path.ptr, &raw_db, flags, null);
    if (rc != c.SQLITE_OK) {
        if (raw_db) |h| _ = c.sqlite3_close(h);
        return error.SqliteOpenFailed;
    }
    const handle = raw_db orelse return error.SqliteOpenFailed;
    defer _ = c.sqlite3_close(handle);
    _ = c.sqlite3_busy_timeout(handle, busy_timeout_ms);

    const schema_sql: [:0]const u8 =
        "PRAGMA synchronous=OFF; PRAGMA journal_mode=MEMORY;" ++
        "CREATE TABLE bconfig(bcname TEXT, bcvalue ANY);" ++
        "CREATE TABLE bblob(blobid INTEGER PRIMARY KEY, uuid TEXT NOT NULL, sz INT NOT NULL, delta ANY, notes TEXT, data BLOB);" ++
        "BEGIN IMMEDIATE;";
    if (c.sqlite3_exec(handle, schema_sql.ptr, null, null, null) != c.SQLITE_OK) {
        return error.SqliteExecFailed;
    }
    errdefer _ = c.sqlite3_exec(handle, "ROLLBACK;", null, null, null);

    const insert_sql: [:0]const u8 = "INSERT INTO bblob(uuid, sz, delta, notes, data) VALUES(?1, ?2, NULL, ?3, ?4);";
    for (entries) |entry| {
        const compressed = try compressFossilBlob(alloc, entry.bytes);
        defer alloc.free(compressed);
        var step_stmt: ?*c.sqlite3_stmt = null;
        if (c.sqlite3_prepare_v2(handle, insert_sql.ptr, @intCast(insert_sql.len), &step_stmt, null) != c.SQLITE_OK) {
            return error.SqlitePrepareFailed;
        }
        const s = step_stmt orelse return error.SqlitePrepareFailed;
        defer _ = c.sqlite3_finalize(s);
        if (c.sqlite3_bind_text(s, 1, entry.uuid.ptr, @intCast(entry.uuid.len), c.SQLITE_STATIC) != c.SQLITE_OK) return error.SqliteBindFailed;
        if (c.sqlite3_bind_int64(s, 2, @intCast(entry.bytes.len)) != c.SQLITE_OK) return error.SqliteBindFailed;
        if (c.sqlite3_bind_text(s, 3, entry.notes.ptr, @intCast(entry.notes.len), c.SQLITE_STATIC) != c.SQLITE_OK) return error.SqliteBindFailed;
        if (c.sqlite3_bind_blob(s, 4, compressed.ptr, @intCast(compressed.len), c.SQLITE_STATIC) != c.SQLITE_OK) return error.SqliteBindFailed;
        if (c.sqlite3_step(s) != c.SQLITE_DONE) return error.SqliteStepFailed;
    }
    if (c.sqlite3_exec(handle, "COMMIT;", null, null, null) != c.SQLITE_OK) {
        return error.SqliteExecFailed;
    }
}

/// Inflate a Fossil `blob.content` value (4-byte big-endian uncompressed size
/// prefix followed by a zlib-compressed stream).
fn inflateFossilBlob(alloc: Allocator, compressed: []const u8) ![]u8 {
    if (compressed.len < 4) return error.InvalidFossilBlob;
    const expected_size: usize = std.mem.readInt(u32, compressed[0..4], .big);
    if (expected_size > max_artifact_bytes) return error.ArtifactTooLarge;
    if (expected_size == 0) return alloc.alloc(u8, 0);

    var in_reader: std.Io.Reader = .fixed(compressed[4..]);
    var window: [std.compress.flate.max_window_len]u8 = undefined;
    var decompress = std.compress.flate.Decompress.init(&in_reader, .zlib, &window);

    var out: std.ArrayList(u8) = .empty;
    errdefer out.deinit(alloc);
    try out.ensureTotalCapacity(alloc, expected_size);

    decompress.reader.appendRemaining(alloc, &out, .limited(expected_size + 1)) catch |err| switch (err) {
        error.StreamTooLong => return error.InvalidFossilBlob,
        else => return error.InvalidFossilBlob,
    };
    if (out.items.len != expected_size) return error.InvalidFossilBlob;
    return out.toOwnedSlice(alloc);
}

/// Apply a Fossil delta to `src`, returning the newly allocated target buffer.
/// Format: `<target_size>\n` followed by `<len>@<offset>,`, `<len>:<bytes>`,
/// and `<checksum>;`.
pub fn applyFossilDelta(alloc: Allocator, src: []const u8, delta: []const u8) ![]u8 {
    var pos: usize = 0;
    const target_size = try readDeltaInt(delta, &pos);
    if (target_size > max_artifact_bytes) return error.ArtifactTooLarge;
    if (pos >= delta.len or delta[pos] != '\n') return error.InvalidFossilDelta;
    pos += 1;

    const out = try alloc.alloc(u8, target_size);
    errdefer alloc.free(out);
    var out_pos: usize = 0;

    while (pos < delta.len) {
        const count = try readDeltaInt(delta, &pos);
        if (pos >= delta.len) return error.InvalidFossilDelta;
        const op = delta[pos];
        pos += 1;

        switch (op) {
            '@' => {
                const offset = try readDeltaInt(delta, &pos);
                if (pos >= delta.len or delta[pos] != ',') return error.InvalidFossilDelta;
                pos += 1;
                if (offset > src.len or count > src.len - offset) return error.InvalidFossilDelta;
                if (count > out.len - out_pos) return error.InvalidFossilDelta;
                @memcpy(out[out_pos .. out_pos + count], src[offset .. offset + count]);
                out_pos += count;
            },
            ':' => {
                if (count > delta.len - pos) return error.InvalidFossilDelta;
                if (count > out.len - out_pos) return error.InvalidFossilDelta;
                @memcpy(out[out_pos .. out_pos + count], delta[pos .. pos + count]);
                pos += count;
                out_pos += count;
            },
            ';' => {
                if (out_pos != target_size) return error.InvalidFossilDelta;
                const expected_checksum: u32 = @truncate(count);
                const actual_checksum = fossilDeltaChecksum(out);
                if (actual_checksum != expected_checksum) return error.DeltaChecksumMismatch;
                return out;
            },
            else => return error.InvalidFossilDelta,
        }
    }
    return error.InvalidFossilDelta;
}

fn readDeltaInt(delta: []const u8, pos: *usize) !usize {
    var value: usize = 0;
    var digits: usize = 0;
    while (pos.* < delta.len) {
        const digit = deltaBase64Digit(delta[pos.*]) orelse break;
        if (value > (std.math.maxInt(usize) >> 6)) return error.InvalidFossilDelta;
        value = (value << 6) | digit;
        pos.* += 1;
        digits += 1;
    }
    if (digits == 0) return error.InvalidFossilDelta;
    return value;
}

fn deltaBase64Digit(ch: u8) ?usize {
    return switch (ch) {
        '0'...'9' => ch - '0',
        'A'...'Z' => ch - 'A' + 10,
        '_' => 36,
        'a'...'z' => ch - 'a' + 37,
        '~' => 63,
        else => null,
    };
}

fn fossilDeltaChecksum(data: []const u8) u32 {
    var sum0: u32 = 0;
    var sum1: u32 = 0;
    var sum2: u32 = 0;
    var sum3: u32 = 0;
    var i: usize = 0;
    while (i + 16 <= data.len) : (i += 16) {
        sum0 +%= @as(u32, data[i + 0]) +% data[i + 4] +% data[i + 8] +% data[i + 12];
        sum1 +%= @as(u32, data[i + 1]) +% data[i + 5] +% data[i + 9] +% data[i + 13];
        sum2 +%= @as(u32, data[i + 2]) +% data[i + 6] +% data[i + 10] +% data[i + 14];
        sum3 +%= @as(u32, data[i + 3]) +% data[i + 7] +% data[i + 11] +% data[i + 15];
    }
    while (i + 4 <= data.len) : (i += 4) {
        sum0 +%= data[i + 0];
        sum1 +%= data[i + 1];
        sum2 +%= data[i + 2];
        sum3 +%= data[i + 3];
    }
    sum3 +%= (sum2 << 8) +% (sum1 << 16) +% (sum0 << 24);
    const rem = data.len - i;
    if (rem >= 3) sum3 +%= (@as(u32, data[i + 2]) << 8);
    if (rem >= 2) sum3 +%= (@as(u32, data[i + 1]) << 16);
    if (rem >= 1) sum3 +%= (@as(u32, data[i + 0]) << 24);
    return sum3;
}

fn isHexPrefix(s: []const u8) bool {
    if (s.len < 4 or s.len > 64) return false;
    for (s) |ch| {
        if (!std.ascii.isDigit(ch) and (ch < 'a' or ch > 'f')) return false;
    }
    return true;
}

fn mapSqliteOpenError(rc: c_int) anyerror {
    return switch (rc) {
        c.SQLITE_BUSY, c.SQLITE_LOCKED => error.SqliteBusy,
        c.SQLITE_CANTOPEN => error.FileNotFound,
        c.SQLITE_PERM, c.SQLITE_READONLY => error.AccessDenied,
        else => error.SqliteOpenFailed,
    };
}

fn mapSqliteStepError(rc: c_int) anyerror {
    return switch (rc) {
        c.SQLITE_BUSY, c.SQLITE_LOCKED => error.SqliteBusy,
        c.SQLITE_CORRUPT, c.SQLITE_NOTADB => error.InvalidFossilDatabase,
        else => error.SqliteStepFailed,
    };
}

pub const CompanyViewsIndex = struct {
    handle: *c.sqlite3,

    pub const ViewRow = struct {
        filename: []const u8,
        id: []const u8,
        actor: []const u8,
        grant_id: []const u8,
        task: []const u8,
        base: []const u8,
        scope: ?[]const u8 = null,
        created_at_ms: ?i64 = null,
    };

    const HeaderEntry = struct {
        filename: []const u8,
        id: []const u8,
        actor: []const u8,
        grant: []const u8,
        task: []const u8,
        base: []const u8,
        scope: ?[]const u8 = null,
        created_at_ms: ?i64 = null,
    };

    const schema_version = "2";

    pub fn open(alloc: Allocator, index_path: []const u8) !CompanyViewsIndex {
        const path_z = try alloc.dupeSentinel(u8, index_path, 0);
        defer alloc.free(path_z);

        var db: ?*c.sqlite3 = null;
        const flags = c.SQLITE_OPEN_READWRITE | c.SQLITE_OPEN_CREATE | c.SQLITE_OPEN_NOMUTEX;
        const rc = c.sqlite3_open_v2(path_z.ptr, &db, flags, null);
        if (rc != c.SQLITE_OK) {
            if (db) |d| _ = c.sqlite3_close(d);
            return mapSqliteOpenError(rc);
        }
        const handle = db orelse return error.SqliteOpenFailed;
        errdefer _ = c.sqlite3_close(handle);

        _ = c.sqlite3_busy_timeout(handle, busy_timeout_ms);

        var self: CompanyViewsIndex = .{ .handle = handle };
        try self.execSql("PRAGMA journal_mode=WAL;");
        try self.execSql("PRAGMA synchronous=NORMAL;");
        try self.ensureSchema(alloc);
        return self;
    }

    pub fn close(self: *CompanyViewsIndex) void {
        _ = c.sqlite3_close(self.handle);
    }

    fn execSql(self: *CompanyViewsIndex, sql: [:0]const u8) !void {
        const rc = c.sqlite3_exec(self.handle, sql.ptr, null, null, null);
        if (rc != c.SQLITE_OK) return mapSqliteStepError(rc);
    }

    fn ensureSchema(self: *CompanyViewsIndex, alloc: Allocator) !void {
        try self.execSql(
            "CREATE TABLE IF NOT EXISTS index_meta (" ++
                "key TEXT PRIMARY KEY, " ++
                "value TEXT NOT NULL" ++
                ");",
        );
        const current_ver = try self.getMeta(alloc, "schema_version");
        defer if (current_ver) |v| alloc.free(v);
        if (current_ver == null or !std.mem.eql(u8, current_ver.?, schema_version)) {
            try self.beginImmediate();
            errdefer self.rollback();
            try self.execSql("DROP TABLE IF EXISTS company_views;");
            try self.execSql("DELETE FROM index_meta WHERE key = 'company_revision';");
            try self.execSql(
                "CREATE TABLE company_views (" ++
                    "filename TEXT PRIMARY KEY, " ++
                    "id TEXT NOT NULL, " ++
                    "actor TEXT NOT NULL, " ++
                    "grant_id TEXT NOT NULL, " ++
                    "task TEXT NOT NULL, " ++
                    "base TEXT NOT NULL, " ++
                    "scope TEXT, " ++
                    "created_at_ms INTEGER NOT NULL DEFAULT 0, " ++
                    "has_created_at_ms INTEGER NOT NULL DEFAULT 1" ++
                    ");",
            );
            try self.execSql(
                "CREATE INDEX idx_company_views_actor_grant " ++
                    "ON company_views (actor, grant_id, created_at_ms DESC, filename);",
            );
            try self.setMeta("schema_version", schema_version);
            try self.commit();
            return;
        }
        try self.execSql(
            "CREATE TABLE IF NOT EXISTS company_views (" ++
                "filename TEXT PRIMARY KEY, " ++
                "id TEXT NOT NULL, " ++
                "actor TEXT NOT NULL, " ++
                "grant_id TEXT NOT NULL, " ++
                "task TEXT NOT NULL, " ++
                "base TEXT NOT NULL, " ++
                "scope TEXT, " ++
                "created_at_ms INTEGER NOT NULL DEFAULT 0, " ++
                "has_created_at_ms INTEGER NOT NULL DEFAULT 1" ++
                ");",
        );
        try self.execSql(
            "CREATE INDEX IF NOT EXISTS idx_company_views_actor_grant " ++
                "ON company_views (actor, grant_id, created_at_ms DESC, filename);",
        );
    }

    pub fn beginImmediate(self: *CompanyViewsIndex) !void {
        try self.execSql("BEGIN IMMEDIATE;");
    }

    pub fn commit(self: *CompanyViewsIndex) !void {
        try self.execSql("COMMIT;");
    }

    pub fn rollback(self: *CompanyViewsIndex) void {
        _ = c.sqlite3_exec(self.handle, "ROLLBACK;", null, null, null);
    }

    pub fn getMeta(self: *CompanyViewsIndex, alloc: Allocator, key: []const u8) !?[]u8 {
        const sql: [:0]const u8 = "SELECT value FROM index_meta WHERE key = ?1 LIMIT 1;";
        var stmt: ?*c.sqlite3_stmt = null;
        if (c.sqlite3_prepare_v2(self.handle, sql.ptr, @intCast(sql.len), &stmt, null) != c.SQLITE_OK) {
            return error.SqlitePrepareFailed;
        }
        const prepared = stmt orelse return error.SqlitePrepareFailed;
        defer _ = c.sqlite3_finalize(prepared);

        if (c.sqlite3_bind_text(prepared, 1, key.ptr, @intCast(key.len), c.SQLITE_STATIC) != c.SQLITE_OK) {
            return error.SqliteBindFailed;
        }
        const rc = c.sqlite3_step(prepared);
        if (rc == c.SQLITE_DONE) return null;
        if (rc != c.SQLITE_ROW) return mapSqliteStepError(rc);
        const ptr = c.sqlite3_column_text(prepared, 0);
        const len: usize = @intCast(@max(c.sqlite3_column_bytes(prepared, 0), 0));
        if (ptr == null) return null;
        return try alloc.dupe(u8, ptr.?[0..len]);
    }

    pub fn setMeta(self: *CompanyViewsIndex, key: []const u8, value: []const u8) !void {
        const sql: [:0]const u8 = "INSERT OR REPLACE INTO index_meta (key, value) VALUES (?1, ?2);";
        var stmt: ?*c.sqlite3_stmt = null;
        if (c.sqlite3_prepare_v2(self.handle, sql.ptr, @intCast(sql.len), &stmt, null) != c.SQLITE_OK) {
            return error.SqlitePrepareFailed;
        }
        const prepared = stmt orelse return error.SqlitePrepareFailed;
        defer _ = c.sqlite3_finalize(prepared);

        if (c.sqlite3_bind_text(prepared, 1, key.ptr, @intCast(key.len), c.SQLITE_STATIC) != c.SQLITE_OK) return error.SqliteBindFailed;
        if (c.sqlite3_bind_text(prepared, 2, value.ptr, @intCast(value.len), c.SQLITE_STATIC) != c.SQLITE_OK) return error.SqliteBindFailed;
        const rc = c.sqlite3_step(prepared);
        if (rc != c.SQLITE_DONE) return mapSqliteStepError(rc);
    }

    pub fn clearViews(self: *CompanyViewsIndex) !void {
        try self.execSql("DELETE FROM company_views;");
    }

    pub fn deleteView(self: *CompanyViewsIndex, filename: []const u8) !void {
        const sql: [:0]const u8 = "DELETE FROM company_views WHERE filename = ?1;";
        var stmt: ?*c.sqlite3_stmt = null;
        if (c.sqlite3_prepare_v2(self.handle, sql.ptr, @intCast(sql.len), &stmt, null) != c.SQLITE_OK) {
            return error.SqlitePrepareFailed;
        }
        const prepared = stmt orelse return error.SqlitePrepareFailed;
        defer _ = c.sqlite3_finalize(prepared);

        if (c.sqlite3_bind_text(prepared, 1, filename.ptr, @intCast(filename.len), c.SQLITE_STATIC) != c.SQLITE_OK) return error.SqliteBindFailed;
        const rc = c.sqlite3_step(prepared);
        if (rc != c.SQLITE_DONE) return mapSqliteStepError(rc);
    }

    pub fn upsertView(self: *CompanyViewsIndex, row: ViewRow) !void {
        const sql: [:0]const u8 =
            "INSERT OR REPLACE INTO company_views " ++
            "(filename, id, actor, grant_id, task, base, scope, created_at_ms, has_created_at_ms) " ++
            "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9);";
        var stmt: ?*c.sqlite3_stmt = null;
        if (c.sqlite3_prepare_v2(self.handle, sql.ptr, @intCast(sql.len), &stmt, null) != c.SQLITE_OK) {
            return error.SqlitePrepareFailed;
        }
        const prepared = stmt orelse return error.SqlitePrepareFailed;
        defer _ = c.sqlite3_finalize(prepared);

        if (c.sqlite3_bind_text(prepared, 1, row.filename.ptr, @intCast(row.filename.len), c.SQLITE_STATIC) != c.SQLITE_OK) return error.SqliteBindFailed;
        if (c.sqlite3_bind_text(prepared, 2, row.id.ptr, @intCast(row.id.len), c.SQLITE_STATIC) != c.SQLITE_OK) return error.SqliteBindFailed;
        if (c.sqlite3_bind_text(prepared, 3, row.actor.ptr, @intCast(row.actor.len), c.SQLITE_STATIC) != c.SQLITE_OK) return error.SqliteBindFailed;
        if (c.sqlite3_bind_text(prepared, 4, row.grant_id.ptr, @intCast(row.grant_id.len), c.SQLITE_STATIC) != c.SQLITE_OK) return error.SqliteBindFailed;
        if (c.sqlite3_bind_text(prepared, 5, row.task.ptr, @intCast(row.task.len), c.SQLITE_STATIC) != c.SQLITE_OK) return error.SqliteBindFailed;
        if (c.sqlite3_bind_text(prepared, 6, row.base.ptr, @intCast(row.base.len), c.SQLITE_STATIC) != c.SQLITE_OK) return error.SqliteBindFailed;
        if (row.scope) |s| {
            if (c.sqlite3_bind_text(prepared, 7, s.ptr, @intCast(s.len), c.SQLITE_STATIC) != c.SQLITE_OK) return error.SqliteBindFailed;
        } else {
            if (c.sqlite3_bind_null(prepared, 7) != c.SQLITE_OK) return error.SqliteBindFailed;
        }
        if (c.sqlite3_bind_int64(prepared, 8, row.created_at_ms orelse 0) != c.SQLITE_OK) return error.SqliteBindFailed;
        if (c.sqlite3_bind_int64(prepared, 9, if (row.created_at_ms != null) 1 else 0) != c.SQLITE_OK) return error.SqliteBindFailed;

        const rc = c.sqlite3_step(prepared);
        if (rc != c.SQLITE_DONE) return mapSqliteStepError(rc);
    }

    pub fn queryHeadersJson(
        self: *CompanyViewsIndex,
        alloc: Allocator,
        actor: []const u8,
        grant_id: []const u8,
        limit: usize,
        offset: usize,
    ) ![]u8 {
        const sql: [:0]const u8 =
            "SELECT filename, id, actor, grant_id, task, base, scope, created_at_ms, has_created_at_ms " ++
            "FROM company_views " ++
            "WHERE actor = ?1 AND grant_id = ?2 " ++
            "ORDER BY created_at_ms DESC, filename " ++
            "LIMIT ?3 OFFSET ?4;";
        var stmt: ?*c.sqlite3_stmt = null;
        if (c.sqlite3_prepare_v2(self.handle, sql.ptr, @intCast(sql.len), &stmt, null) != c.SQLITE_OK) {
            return error.SqlitePrepareFailed;
        }
        const prepared = stmt orelse return error.SqlitePrepareFailed;
        defer _ = c.sqlite3_finalize(prepared);

        if (c.sqlite3_bind_text(prepared, 1, actor.ptr, @intCast(actor.len), c.SQLITE_STATIC) != c.SQLITE_OK) return error.SqliteBindFailed;
        if (c.sqlite3_bind_text(prepared, 2, grant_id.ptr, @intCast(grant_id.len), c.SQLITE_STATIC) != c.SQLITE_OK) return error.SqliteBindFailed;
        if (c.sqlite3_bind_int64(prepared, 3, @intCast(limit)) != c.SQLITE_OK) return error.SqliteBindFailed;
        if (c.sqlite3_bind_int64(prepared, 4, @intCast(offset)) != c.SQLITE_OK) return error.SqliteBindFailed;

        var arena_state = std.heap.ArenaAllocator.init(std.heap.page_allocator);
        defer arena_state.deinit();
        const arena = arena_state.allocator();

        const Outer = struct { entry: []const u8 };
        var rows: std.ArrayList(Outer) = .empty;

        while (true) {
            const rc = c.sqlite3_step(prepared);
            if (rc == c.SQLITE_DONE) break;
            if (rc != c.SQLITE_ROW) return mapSqliteStepError(rc);

            const filename = try colText(arena, prepared, 0);
            const id = try colText(arena, prepared, 1);
            const row_actor = try colText(arena, prepared, 2);
            const row_grant = try colText(arena, prepared, 3);
            const task = try colText(arena, prepared, 4);
            const base = try colText(arena, prepared, 5);
            const scope: ?[]const u8 = if (c.sqlite3_column_type(prepared, 6) == c.SQLITE_NULL) null else try colText(arena, prepared, 6);
            const raw_created = c.sqlite3_column_int64(prepared, 7);
            const has_created = c.sqlite3_column_int64(prepared, 8) != 0;

            const entry_json = try std.json.Stringify.valueAlloc(arena, HeaderEntry{
                .filename = filename,
                .id = id,
                .actor = row_actor,
                .grant = row_grant,
                .task = task,
                .base = base,
                .scope = scope,
                .created_at_ms = if (has_created) raw_created else null,
            }, .{});
            try rows.append(arena, .{ .entry = entry_json });
        }

        const out_json = try std.json.Stringify.valueAlloc(arena, rows.items, .{});
        return try alloc.dupe(u8, out_json);
    }

    fn colText(alloc: Allocator, stmt: *c.sqlite3_stmt, col: c_int) ![]const u8 {
        const ptr = c.sqlite3_column_text(stmt, col);
        const len: usize = @intCast(@max(c.sqlite3_column_bytes(stmt, col), 0));
        const slice = if (ptr != null and len > 0) ptr.?[0..len] else "";
        return try alloc.dupe(u8, slice);
    }
};

// --- Tests ---

fn runFossilForTest(alloc: Allocator, cwd: ?[]const u8, argv: []const []const u8) ![]u8 {
    const result = try std.process.run(alloc, std.testing.io, .{
        .argv = argv,
        .cwd = if (cwd) |path| .{ .path = path } else .inherit,
    });
    defer alloc.free(result.stderr);
    switch (result.term) {
        .exited => |code| if (code == 0) return result.stdout,
        else => {},
    }
    alloc.free(result.stdout);
    return error.FossilTestCommandFailed;
}

fn parseWhatisArtifact(output: []const u8) ?[]const u8 {
    var lines = std.mem.splitScalar(u8, output, '\n');
    while (lines.next()) |line| {
        if (std.mem.startsWith(u8, line, "artifact:")) {
            return std.mem.trim(u8, line["artifact:".len..], " \t\r");
        }
    }
    return null;
}

const fossil_bin = "fossil";

test "fossil_sqlite_reader: parity with fossil cat and whatis across delta chains and branches" {
    const alloc = std.testing.allocator;
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();

    const root = try io_mod.dirRealpathAlloc(alloc, tmp.dir, ".");
    defer alloc.free(root);

    const repo_path = try std.Io.Dir.path.join(alloc, &.{ root, "repo.fossil" });
    defer alloc.free(repo_path);
    const work_dir = try std.Io.Dir.path.join(alloc, &.{ root, "work" });
    defer alloc.free(work_dir);
    try tmp.dir.createDir(std.testing.io, "work", .default_dir);

    {
        const out = try runFossilForTest(alloc, root, &.{ fossil_bin, "init", "--admin-user", "tester", repo_path });
        alloc.free(out);
    }
    {
        const out = try runFossilForTest(alloc, work_dir, &.{ fossil_bin, "open", repo_path });
        alloc.free(out);
    }
    {
        const out = try runFossilForTest(alloc, work_dir, &.{ fossil_bin, "user", "default", "tester" });
        alloc.free(out);
    }

    // Revision 1: initial file with enough repeating structure to encourage delta compression later.
    var rev1_buf: std.ArrayList(u8) = .empty;
    defer rev1_buf.deinit(alloc);
    for (0..80) |i| {
        const line = try alloc.print("line {d}: the quick brown fox jumps over the lazy dog\n", .{i});
        defer alloc.free(line);
        try rev1_buf.appendSlice(alloc, line);
    }
    const work_sub = try tmp.dir.openDir(std.testing.io, "work", .{});
    defer work_sub.close(std.testing.io);

    try work_sub.writeFile(std.testing.io, .{ .sub_path = "notes.txt", .data = rev1_buf.items });
    try work_sub.createDirPath(std.testing.io, "docs/sub");
    try work_sub.writeFile(std.testing.io, .{ .sub_path = "docs/sub/readme with spaces.md", .data = "nested file v1\n" });
    {
        const out = try runFossilForTest(alloc, work_dir, &.{ fossil_bin, "add", "notes.txt", "docs/sub/readme with spaces.md" });
        alloc.free(out);
    }
    {
        const out = try runFossilForTest(alloc, work_dir, &.{ fossil_bin, "commit", "-m", "rev1" });
        alloc.free(out);
    }
    const rev1_whatis = try runFossilForTest(alloc, work_dir, &.{ fossil_bin, "whatis", "--type", "ci", "trunk" });
    defer alloc.free(rev1_whatis);
    const rev1_uuid = try alloc.dupe(u8, parseWhatisArtifact(rev1_whatis) orelse return error.MissingTestArtifact);
    defer alloc.free(rev1_uuid);

    // Revision 2: small edit to notes.txt so Fossil stores a delta.
    var rev2_buf: std.ArrayList(u8) = .empty;
    defer rev2_buf.deinit(alloc);
    try rev2_buf.appendSlice(alloc, rev1_buf.items);
    try rev2_buf.appendSlice(alloc, "appended line in rev2\n");
    try work_sub.writeFile(std.testing.io, .{ .sub_path = "notes.txt", .data = rev2_buf.items });
    {
        const out = try runFossilForTest(alloc, work_dir, &.{ fossil_bin, "commit", "-m", "rev2" });
        alloc.free(out);
    }

    // Revision 3: another small edit to chain deltas.
    var rev3_buf: std.ArrayList(u8) = .empty;
    defer rev3_buf.deinit(alloc);
    try rev3_buf.appendSlice(alloc, rev2_buf.items);
    try rev3_buf.appendSlice(alloc, "appended line in rev3\n");
    try work_sub.writeFile(std.testing.io, .{ .sub_path = "notes.txt", .data = rev3_buf.items });
    {
        const out = try runFossilForTest(alloc, work_dir, &.{ fossil_bin, "commit", "-m", "rev3" });
        alloc.free(out);
    }

    // Branch `feat` with a modification.
    {
        const out = try runFossilForTest(alloc, work_dir, &.{ fossil_bin, "branch", "new", "feat", "trunk" });
        alloc.free(out);
    }
    {
        const out = try runFossilForTest(alloc, work_dir, &.{ fossil_bin, "update", "feat" });
        alloc.free(out);
    }
    try work_sub.writeFile(std.testing.io, .{ .sub_path = "docs/sub/readme with spaces.md", .data = "nested file on feat\n" });
    {
        const out = try runFossilForTest(alloc, work_dir, &.{ fossil_bin, "commit", "-m", "feat1" });
        alloc.free(out);
    }

    // Enable WAL mode on the repository.
    try enableWalMode(alloc, repo_path);

    // Verify at least one delta actually exists in the repository.
    {
        const qr = try queryReadOnly(alloc, repo_path, "SELECT count(*) FROM delta;");
        defer qr.deinit(alloc);
        try std.testing.expectEqual(@as(usize, 1), qr.rows.len);
        try std.testing.expect(qr.rows[0][0].integer > 0);
    }

    // Parity: fullRevision vs fossil whatis --type ci
    for ([_][]const u8{ "trunk", "feat", rev1_uuid[0..12], rev1_uuid[0..40], rev1_uuid }) |ref| {
        const expected_whatis = try runFossilForTest(alloc, root, &.{ fossil_bin, "whatis", "--type", "ci", "-R", repo_path, ref });
        defer alloc.free(expected_whatis);
        const expected_uuid = parseWhatisArtifact(expected_whatis) orelse return error.MissingTestArtifact;

        const actual_uuid = try fullRevision(alloc, repo_path, ref);
        defer alloc.free(actual_uuid);
        try std.testing.expectEqualStrings(expected_uuid, actual_uuid);
    }

    // Parity: readFileAtRevision vs fossil cat -r
    const Cases = struct { rev: []const u8, path: []const u8 };
    for ([_]Cases{
        .{ .rev = rev1_uuid, .path = "notes.txt" },
        .{ .rev = "trunk", .path = "notes.txt" },
        .{ .rev = "feat", .path = "notes.txt" },
        .{ .rev = "trunk", .path = "docs/sub/readme with spaces.md" },
        .{ .rev = "feat", .path = "docs/sub/readme with spaces.md" },
    }) |case| {
        const expected_bytes = try runFossilForTest(alloc, root, &.{ fossil_bin, "cat", "-R", repo_path, "-r", case.rev, case.path });
        defer alloc.free(expected_bytes);

        const actual_bytes = try readFileAtRevision(alloc, repo_path, case.rev, case.path);
        defer alloc.free(actual_bytes);
        try std.testing.expectEqualSlices(u8, expected_bytes, actual_bytes);
    }
}

test "fossil_sqlite_reader: concurrent multi-thread reads succeed while lock files and active writer exist" {
    const alloc = std.testing.allocator;
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();

    const root = try io_mod.dirRealpathAlloc(alloc, tmp.dir, ".");
    defer alloc.free(root);

    const repo_path = try std.Io.Dir.path.join(alloc, &.{ root, "repo.fossil" });
    defer alloc.free(repo_path);
    const work_dir = try std.Io.Dir.path.join(alloc, &.{ root, "work" });
    defer alloc.free(work_dir);
    try tmp.dir.createDir(std.testing.io, "work", .default_dir);

    {
        const out = try runFossilForTest(alloc, root, &.{ fossil_bin, "init", "--admin-user", "tester", repo_path });
        alloc.free(out);
    }
    {
        const out = try runFossilForTest(alloc, work_dir, &.{ fossil_bin, "open", repo_path });
        alloc.free(out);
    }
    {
        const out = try runFossilForTest(alloc, work_dir, &.{ fossil_bin, "user", "default", "tester" });
        alloc.free(out);
    }

    const work_sub = try tmp.dir.openDir(std.testing.io, "work", .{});
    defer work_sub.close(std.testing.io);
    try work_sub.writeFile(std.testing.io, .{ .sub_path = "shared.txt", .data = "concurrent read payload\n" });
    {
        const out = try runFossilForTest(alloc, work_dir, &.{ fossil_bin, "add", "shared.txt" });
        alloc.free(out);
    }
    {
        const out = try runFossilForTest(alloc, work_dir, &.{ fossil_bin, "commit", "-m", "initial" });
        alloc.free(out);
    }

    try enableWalMode(alloc, repo_path);

    // Simulate held workspace lock files (`command.lock`, `writer.lock`) and an
    // active SQLite WAL writer transaction on another connection.
    try tmp.dir.writeFile(std.testing.io, .{ .sub_path = "command.lock", .data = "held" });
    try tmp.dir.writeFile(std.testing.io, .{ .sub_path = "writer.lock", .data = "held" });

    const repo_path_z = try alloc.dupeSentinel(u8, repo_path, 0);
    defer alloc.free(repo_path_z);
    var writer_db: ?*c.sqlite3 = null;
    try std.testing.expectEqual(@as(c_int, c.SQLITE_OK), c.sqlite3_open_v2(repo_path_z.ptr, &writer_db, c.SQLITE_OPEN_READWRITE, null));
    defer if (writer_db) |w| {
        _ = c.sqlite3_exec(w, "ROLLBACK;", null, null, null);
        _ = c.sqlite3_close(w);
    };
    try std.testing.expectEqual(@as(c_int, c.SQLITE_OK), c.sqlite3_exec(writer_db.?, "BEGIN IMMEDIATE;", null, null, null));

    const WorkerCtx = struct {
        repo_path: []const u8,
        failed: std.atomic.Value(bool) = std.atomic.Value(bool).init(false),
    };
    var ctx = WorkerCtx{ .repo_path = repo_path };

    const worker_fn = struct {
        fn run(c_ptr: *WorkerCtx) void {
            const thread_alloc = std.heap.c_allocator;
            for (0..8) |_| {
                const rev = fullRevision(thread_alloc, c_ptr.repo_path, "trunk") catch {
                    c_ptr.failed.store(true, .release);
                    return;
                };
                defer thread_alloc.free(rev);
                const bytes = readFileAtRevision(thread_alloc, c_ptr.repo_path, rev, "shared.txt") catch {
                    c_ptr.failed.store(true, .release);
                    return;
                };
                defer thread_alloc.free(bytes);
                if (!std.mem.eql(u8, bytes, "concurrent read payload\n")) {
                    c_ptr.failed.store(true, .release);
                    return;
                }
            }
        }
    }.run;

    var threads: [4]std.Thread = undefined;
    for (&threads) |*t| {
        t.* = try std.Thread.spawn(.{}, worker_fn, .{&ctx});
    }
    for (&threads) |*t| t.join();

    try std.testing.expect(!ctx.failed.load(.acquire));
}

test "fossil_sqlite_reader: disableRepoChecksum sets repo-cksum off and preserves delta commit integrity" {
    const alloc = std.testing.allocator;
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();

    const root = try io_mod.dirRealpathAlloc(alloc, tmp.dir, ".");
    defer alloc.free(root);
    const repo_path = try std.Io.Dir.path.join(alloc, &.{ root, "repo.fossil" });
    defer alloc.free(repo_path);
    const work_dir = try std.Io.Dir.path.join(alloc, &.{ root, "work" });
    defer alloc.free(work_dir);
    try tmp.dir.createDir(std.testing.io, "work", .default_dir);

    {
        const out = try runFossilForTest(alloc, root, &.{ fossil_bin, "init", "--admin-user", "tester", repo_path });
        alloc.free(out);
    }
    try disableRepoChecksum(alloc, repo_path);

    const qr = try queryReadOnly(alloc, repo_path, "SELECT value FROM config WHERE name='repo-cksum';");
    defer qr.deinit(alloc);
    try std.testing.expectEqual(@as(usize, 1), qr.rows.len);
    try std.testing.expectEqualStrings("off", qr.rows[0][0].text);

    {
        const out = try runFossilForTest(alloc, work_dir, &.{ fossil_bin, "open", repo_path });
        alloc.free(out);
    }
    {
        const out = try runFossilForTest(alloc, work_dir, &.{ fossil_bin, "user", "default", "tester" });
        alloc.free(out);
    }
    const work_sub = try tmp.dir.openDir(std.testing.io, "work", .{});
    defer work_sub.close(std.testing.io);
    try work_sub.writeFile(std.testing.io, .{ .sub_path = "note.txt", .data = "delta check\n" });
    {
        const out = try runFossilForTest(alloc, work_dir, &.{ fossil_bin, "add", "note.txt" });
        alloc.free(out);
    }
    {
        const out = try runFossilForTest(alloc, work_dir, &.{ fossil_bin, "commit", "--delta", "--nosync", "--nosign", "--no-verify", "--no-warnings", "-m", "delta commit" });
        alloc.free(out);
    }
    const content = try readFileAtRevision(alloc, repo_path, "trunk", "note.txt");
    defer alloc.free(content);
    try std.testing.expectEqualStrings("delta check\n", content);

    const integrity = try runFossilForTest(alloc, root, &.{ fossil_bin, "test-integrity", "-R", repo_path });
    defer alloc.free(integrity);
    try std.testing.expect(std.mem.find(u8, integrity, "0 errors") != null);
}

test "fossil_sqlite_reader: readCheckoutState reads repository hash merge and staged state without subprocesses" {
    const alloc = std.testing.allocator;
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();

    const root = try io_mod.dirRealpathAlloc(alloc, tmp.dir, ".");
    defer alloc.free(root);
    const repo_path = try std.Io.Dir.path.join(alloc, &.{ root, "repo.fossil" });
    defer alloc.free(repo_path);
    const work_dir = try std.Io.Dir.path.join(alloc, &.{ root, "work" });
    defer alloc.free(work_dir);
    try tmp.dir.createDir(std.testing.io, "work", .default_dir);

    {
        const out = try runFossilForTest(alloc, root, &.{ fossil_bin, "init", "--admin-user", "tester", repo_path });
        alloc.free(out);
    }
    {
        const out = try runFossilForTest(alloc, work_dir, &.{ fossil_bin, "open", "--keep", "--nosync", repo_path });
        alloc.free(out);
    }
    const checkout_db = try std.Io.Dir.path.join(alloc, &.{ work_dir, ".fslckout" });
    defer alloc.free(checkout_db);

    const trunk_rev = try fullRevision(alloc, repo_path, "trunk");
    defer alloc.free(trunk_rev);

    const clean = try readCheckoutState(alloc, checkout_db);
    defer clean.deinit(alloc);
    try std.testing.expectEqualStrings(repo_path, clean.repository);
    try std.testing.expect(clean.checkout_hash != null);
    try std.testing.expectEqualStrings(trunk_rev, clean.checkout_hash.?);
    try std.testing.expect(!clean.has_pending_merge);
    try std.testing.expect(!clean.has_staged_changes);

    const work_sub = try tmp.dir.openDir(std.testing.io, "work", .{});
    defer work_sub.close(std.testing.io);
    try work_sub.writeFile(std.testing.io, .{ .sub_path = "staged.txt", .data = "pending\n" });
    {
        const out = try runFossilForTest(alloc, work_dir, &.{ fossil_bin, "add", "--", "staged.txt" });
        alloc.free(out);
    }

    const staged = try readCheckoutState(alloc, checkout_db);
    defer staged.deinit(alloc);
    try std.testing.expect(staged.has_staged_changes);
    try std.testing.expect(staged.has_sparse_mutations);
    try std.testing.expect(!staged.has_pending_merge);
}

test "fossil_sqlite_reader: compressFossilBlob round-trips empty, small, and multi-block payloads" {
    const alloc = std.testing.allocator;
    const cases = [_][]const u8{
        "",
        "hello fossil bundle\n",
        "{\"key\":\"value\",\"list\":[1,2,3]}",
    };
    for (cases) |raw| {
        const compressed = try compressFossilBlob(alloc, raw);
        defer alloc.free(compressed);
        const inflated = try inflateFossilBlob(alloc, compressed);
        defer alloc.free(inflated);
        try std.testing.expectEqualSlices(u8, raw, inflated);
    }

    // Multi-block payload (> 65535 bytes) exercises multi-chunk stored deflate blocks.
    const big = try alloc.alloc(u8, 70_000);
    defer alloc.free(big);
    for (big, 0..) |*byte, idx| byte.* = @truncate(idx *% 31 +% 7);
    const compressed_big = try compressFossilBlob(alloc, big);
    defer alloc.free(compressed_big);
    const inflated_big = try inflateFossilBlob(alloc, compressed_big);
    defer alloc.free(inflated_big);
    try std.testing.expectEqualSlices(u8, big, inflated_big);
}
