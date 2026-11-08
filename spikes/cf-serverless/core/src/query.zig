//! The query engine: one query shape (go-columnar-v3's store.Query), two paths.
//!  - rollup path: whole days for a group by a dimension (filters only on that dimension), totals with
//!    one eq filter, and totals/time buckets with no filter on any piece of a day that is a prefix or a
//!    suffix on the 15-minute grid (local days of real zones are);
//!  - scan path: arbitrary AND filters over the day's columns, for everything else;
//!  - merge: a day with uncompacted (tail) events is rebuilt in memory, then scanned.
//! Semantics as in v3: rows are events with from <= ts < to matching all filters; pageviews/events count
//! matching rows; visitors = distinct visitors with a matching pageview; sessions = distinct sessions
//! with a matching pageview, bounces/duration over those (whole-session values). Visitor ids rotate
//! daily, so per-day partial results add up exactly.
const std = @import("std");
const enc = @import("enc.zig");
const ev = @import("event.zig");
const dayz = @import("day.zig");
const roll = @import("rollup.zig");
const Allocator = std.mem.Allocator;
const Metrics = roll.Metrics;

pub const Span = struct { end: i64, off: i64 };
pub const QFilter = struct { dim: []const u8, op: []const u8, values: []const []const u8 = &.{} };
pub const QueryIn = struct {
    site: []const u8 = "",
    from: i64 = 0,
    to: i64 = 0,
    tz: []const u8 = "",
    spans: ?[]const Span = null,
    filters: ?[]const QFilter = null,
    group_by: []const u8 = "",
    metrics: i64 = 0,
    order_by: []const u8 = "",
    limit: i64 = 0,
};

pub const m_pageviews = 1;
pub const m_visitors = 2;
pub const m_sessions = 4;
pub const m_events = 8;
pub const m_all = 15;

const hour_us: i64 = 3_600_000_000;
const week_us: i64 = 7 * ev.day_us;

pub const DimRef = union(enum) { row: usize, entry, exit };
pub const Group = union(enum) { none, dim: DimRef, time: i64 };
const Op = enum { eq, neq, in, contains, prefix };
const CFilter = struct { dim: DimRef, op: Op, values: []const []const u8 };
const OrderBy = enum { pageviews, visitors, sessions, events };

pub const QueryError = error{ BadQuery, OutOfMemory };

pub const Compiled = struct {
    site: []const u8,
    from: i64,
    to: i64,
    spans: []const Span,
    filters: []const CFilter,
    group: Group,
    metrics: i64,
    order: OrderBy,
    limit: usize,
    err_msg: []const u8 = "",

    pub fn offAt(c: *const Compiled, ts: i64) i64 {
        for (c.spans) |s| if (ts < s.end) return s.off;
        return if (c.spans.len > 0) c.spans[c.spans.len - 1].off else 0;
    }
    pub fn bucket(c: *const Compiled, ts: i64) i64 {
        return floorLocal(ts + c.offAt(ts), c.group.time);
    }
    fn usesTs(c: *const Compiled) bool {
        return c.group == .time;
    }
};

fn floorLocal(local: i64, unit: i64) i64 {
    if (unit == week_us) {
        const mon = -3 * ev.day_us; // 1969-12-29 was a Monday
        return @divFloor(local - mon, week_us) * week_us + mon;
    }
    return @divFloor(local, unit) * unit;
}

fn parseDim(name: []const u8) ?DimRef {
    if (std.mem.eql(u8, name, "entry_page")) return .entry;
    if (std.mem.eql(u8, name, "exit_page")) return .exit;
    if (std.mem.eql(u8, name, "props")) return null; // stored, not queryable in this spike
    if (ev.dimIndex(name)) |i| return .{ .row = i };
    return null;
}

fn dimEql(x: DimRef, y: DimRef) bool {
    return switch (x) {
        .row => |i| y == .row and y.row == i,
        .entry => y == .entry,
        .exit => y == .exit,
    };
}

pub fn compile(a: Allocator, q: QueryIn) QueryError!Compiled {
    if (q.site.len == 0 or q.to < q.from) return error.BadQuery;
    var fs: std.ArrayList(CFilter) = .empty;
    for (q.filters orelse &.{}) |f| {
        const d = parseDim(f.dim) orelse return error.BadQuery;
        const op = std.meta.stringToEnum(Op, f.op) orelse return error.BadQuery;
        if (op != .in and f.values.len != 1) return error.BadQuery;
        try fs.append(a, .{ .dim = d, .op = op, .values = f.values });
    }
    var g: Group = .none;
    if (std.mem.eql(u8, q.group_by, "time:hour")) {
        g = .{ .time = hour_us };
    } else if (std.mem.eql(u8, q.group_by, "time:day")) {
        g = .{ .time = ev.day_us };
    } else if (std.mem.eql(u8, q.group_by, "time:week")) {
        g = .{ .time = week_us };
    } else if (q.group_by.len > 0) {
        g = .{ .dim = parseDim(q.group_by) orelse return error.BadQuery };
    }
    const order: OrderBy = if (q.order_by.len == 0) .pageviews else std.meta.stringToEnum(OrderBy, q.order_by) orelse return error.BadQuery;
    return .{
        .site = q.site,
        .from = q.from,
        .to = q.to,
        .spans = q.spans orelse &.{},
        .filters = fs.items,
        .group = g,
        .metrics = if (q.metrics == 0) m_all else q.metrics,
        .order = order,
        .limit = if (q.limit > 0) @intCast(q.limit) else 0,
    };
}

fn matches(f: *const CFilter, s: []const u8) bool {
    return switch (f.op) {
        .eq => std.mem.eql(u8, s, f.values[0]),
        .neq => !std.mem.eql(u8, s, f.values[0]),
        .in => for (f.values) |v| {
            if (std.mem.eql(u8, s, v)) break true;
        } else false,
        .contains => std.mem.indexOf(u8, s, f.values[0]) != null,
        .prefix => std.mem.startsWith(u8, s, f.values[0]),
    };
}

// ---------------------------------------------------------------- planning

pub const Mode = enum { rollup, scan, merge };

pub const DayAvail = struct { day: i64, blob: bool = false, rollup: bool = false, tail: bool = false };

const Piece = struct { lo: i64, hi: i64, full: bool };

fn pieceOf(c: *const Compiled, day: i64) Piece {
    const d0 = day * ev.day_us;
    const lo = @max(c.from, d0);
    const hi = @min(c.to, d0 + ev.day_us);
    return .{ .lo = lo, .hi = hi, .full = lo == d0 and hi == d0 + ev.day_us };
}

/// A run of slots [s0, s1) that forms one output bucket (bucket ignored for totals).
pub const Run = struct { s0: usize, s1: usize, bucket: i64 };

/// Splits a day piece into prefix/suffix slot runs, or null if the slot tables cannot answer it.
fn slotRuns(a: Allocator, c: *const Compiled, day: i64, p: Piece) !?[]Run {
    const d0 = day * ev.day_us;
    if (@mod(p.lo - d0, roll.slot_us) != 0 or @mod(p.hi - d0, roll.slot_us) != 0) return null;
    const s0: usize = @intCast(@divExact(p.lo - d0, roll.slot_us));
    const s1: usize = @intCast(@divExact(p.hi - d0, roll.slot_us));
    var runs: std.ArrayList(Run) = .empty;
    if (c.group != .time) {
        try runs.append(a, .{ .s0 = s0, .s1 = s1, .bucket = 0 });
    } else {
        var s = s0;
        while (s < s1) : (s += 1) {
            const t0 = d0 + @as(i64, @intCast(s)) * roll.slot_us;
            const t1 = t0 + roll.slot_us - 1;
            if (c.offAt(t0) != c.offAt(t1)) return null;
            const b = c.bucket(t0);
            if (c.bucket(t1) != b) return null;
            if (runs.items.len > 0 and runs.items[runs.items.len - 1].bucket == b) {
                runs.items[runs.items.len - 1].s1 = s + 1;
            } else {
                for (runs.items) |r| if (r.bucket == b) return null; // the bucket comes back (fall-back hour)
                try runs.append(a, .{ .s0 = s, .s1 = s + 1, .bucket = b });
            }
        }
    }
    for (runs.items) |r| if (r.s0 != 0 and r.s1 != roll.nslots) return null;
    return runs.items;
}

const RollupKind = enum { none, slots, table_all, table_one };

fn rollupKind(a: Allocator, c: *const Compiled, day: i64) !RollupKind {
    const p = pieceOf(c, day);
    switch (c.group) {
        .none => {
            if (c.filters.len == 0) return if (try slotRuns(a, c, day, p) != null) .slots else .none;
            if (c.filters.len == 1 and p.full) {
                const f = c.filters[0];
                if (f.op == .eq or (f.op == .in and f.values.len == 1)) return .table_one;
            }
            return .none;
        },
        .time => {
            if (c.filters.len == 0 and try slotRuns(a, c, day, p) != null) return .slots;
            return .none;
        },
        .dim => |g| {
            if (!p.full) return .none;
            for (c.filters) |f| if (!dimEql(f.dim, g)) return .none;
            return .table_all;
        },
    }
}

fn tableOf(d: DimRef) usize {
    return switch (d) {
        .row => |i| i,
        .entry => roll.t_entry,
        .exit => roll.t_exit,
    };
}

pub fn modeFor(a: Allocator, c: *const Compiled, av: DayAvail, use_rollups: bool) !Mode {
    if (av.tail) return .merge;
    if (use_rollups and av.rollup and try rollupKind(a, c, av.day) != .none) return .rollup;
    return .scan;
}

/// Columns a scan of this day needs.
pub fn scanCols(a: Allocator, c: *const Compiled, day: i64) ![]u32 {
    var need: [dayz.ncols]bool = @splat(false);
    for ([_]usize{ dayz.c_header, dayz.c_user_rows, dayz.c_typ, dayz.c_user_sess, dayz.c_sess_rows, dayz.c_sess_pv, dayz.c_sess_dur }) |i| need[i] = true;
    if (!pieceOf(c, day).full or c.usesTs()) need[dayz.c_ts] = true;
    const mark = struct {
        fn f(n: *[dayz.ncols]bool, d: DimRef) void {
            switch (d) {
                .row => |i| {
                    n[dayz.dictCol(i)] = true;
                    n[dayz.codesCol(i)] = true;
                },
                .entry, .exit => {
                    n[dayz.dictCol(0)] = true;
                    n[if (d == .entry) dayz.c_sess_entry else dayz.c_sess_exit] = true;
                },
            }
        }
    }.f;
    for (c.filters) |f| mark(&need, f.dim);
    if (c.group == .dim) mark(&need, c.group.dim);
    var out: std.ArrayList(u32) = .empty;
    for (need, 0..) |x, i| if (x) try out.append(a, @intCast(i));
    return out.items;
}

// ---------------------------------------------------------------- execution

pub const Acc = struct {
    a: Allocator,
    by_key: std.StringHashMapUnmanaged(Metrics) = .empty,
    by_bucket: std.AutoHashMapUnmanaged(i64, Metrics) = .empty,
    rollup_days: u32 = 0,
    scan_days: u32 = 0,
    merge_days: u32 = 0,
    scanned_rows: u64 = 0,

    fn addKey(acc: *Acc, k: []const u8, m: Metrics) !void {
        const g = try acc.by_key.getOrPut(acc.a, k);
        if (!g.found_existing) {
            g.key_ptr.* = try acc.a.dupe(u8, k);
            g.value_ptr.* = .{};
        }
        g.value_ptr.* = roll.add(g.value_ptr.*, m);
    }
    fn addBucket(acc: *Acc, b: i64, m: Metrics) !void {
        const g = try acc.by_bucket.getOrPut(acc.a, b);
        if (!g.found_existing) g.value_ptr.* = .{};
        g.value_ptr.* = roll.add(g.value_ptr.*, m);
    }
};

/// Rollup sections a rollup-mode day needs for this query.
pub fn rollupSections(a: Allocator, c: *const Compiled, day: i64) ![]const u32 {
    return switch (try rollupKind(a, c, day)) {
        .none => &.{},
        .slots => try a.dupe(u32, &.{0}),
        .table_one => try a.dupe(u32, &.{ 0, @intCast(1 + tableOf(c.filters[0].dim)) }),
        .table_all => try a.dupe(u32, &.{ 0, @intCast(1 + tableOf(c.group.dim)) }),
    };
}

pub fn applyRollup(a: Allocator, c: *const Compiled, r: *const roll.Rollup, acc: *Acc) !void {
    acc.rollup_days += 1;
    for ((try rollupSections(a, c, r.day))[1..]) |sec| if (!r.has[sec - 1]) return error.BadQuery;
    switch (try rollupKind(a, c, r.day)) {
        .none => return error.BadQuery,
        .slots => {
            const runs = (try slotRuns(a, c, r.day, pieceOf(c, r.day))).?;
            for (runs) |run| {
                var m: Metrics = if (run.s0 == 0) r.pre[run.s1] else r.suf[run.s0];
                for (run.s0..run.s1) |s| {
                    m.pv += r.pv_slot[s];
                    m.ev += r.ev_slot[s];
                }
                if (m.pv + m.ev == 0) continue;
                if (c.group == .time) try acc.addBucket(run.bucket, m) else try acc.addKey("", m);
            }
        },
        .table_one => {
            const f = c.filters[0];
            const t = &r.tables[tableOf(f.dim)];
            for (t.keys, t.m) |k, m| if (std.mem.eql(u8, k, f.values[0])) try acc.addKey("", m);
        },
        .table_all => {
            const t = &r.tables[tableOf(c.group.dim)];
            outer: for (t.keys, t.m) |k, m| {
                for (c.filters) |*f| if (!matches(f, k)) continue :outer;
                try acc.addKey(k, m);
            }
        },
    }
}

fn allowedTable(a: Allocator, d: *const dayz.Day, f: *const CFilter) ![]bool {
    const dict = switch (f.dim) {
        .row => |i| d.dims[i].dict,
        .entry, .exit => d.dims[0].dict,
    };
    const t = try a.alloc(bool, dict.len);
    for (dict, 0..) |s, i| t[i] = matches(f, s);
    return t;
}

pub fn scanDay(a: Allocator, c: *const Compiled, d: *const dayz.Day, acc: *Acc) !void {
    const p = pieceOf(c, d.day);
    const need_ts = !p.full or c.usesTs();
    if (need_ts and !d.has[dayz.c_ts]) return error.BadQuery;
    const nf = c.filters.len;
    const allowed = try a.alloc([]bool, nf);
    for (c.filters, 0..) |*f, i| {
        const ok = switch (f.dim) {
            .row => |x| d.has[dayz.dictCol(x)] and d.has[dayz.codesCol(x)],
            .entry => d.has[dayz.dictCol(0)] and d.has[dayz.c_sess_entry],
            .exit => d.has[dayz.dictCol(0)] and d.has[dayz.c_sess_exit],
        };
        if (!ok) return error.BadQuery;
        allowed[i] = try allowedTable(a, d, f);
    }
    // group slots: a dictionary code, a bucket index, or 0
    var ngroups: usize = if (c.group == .time) 0 else 1;
    var keys: []const []const u8 = &.{""};
    var bucket_vals: std.ArrayList(i64) = .empty;
    var bucket_idx: std.AutoHashMapUnmanaged(i64, u32) = .empty;
    switch (c.group) {
        .none => {},
        .time => {},
        .dim => |g| {
            const di: usize = switch (g) {
                .row => |i| i,
                else => 0,
            };
            if (!d.has[dayz.dictCol(di)]) return error.BadQuery;
            keys = d.dims[di].dict;
            ngroups = keys.len;
            if (g == .row and !d.has[dayz.codesCol(di)]) return error.BadQuery;
            if (g == .entry and !d.has[dayz.c_sess_entry]) return error.BadQuery;
            if (g == .exit and !d.has[dayz.c_sess_exit]) return error.BadQuery;
        },
    }
    var m: std.ArrayList(Metrics) = .empty;
    var lastU: std.ArrayList(u32) = .empty;
    var lastS: std.ArrayList(u32) = .empty;
    try m.appendNTimes(a, .{}, ngroups);
    try lastU.appendNTimes(a, std.math.maxInt(u32), ngroups);
    try lastS.appendNTimes(a, std.math.maxInt(u32), ngroups);
    var scanned: u64 = 0;
    for (0..d.nusers) |u| {
        sess: for (d.user_sess[u]..d.user_sess[u + 1]) |s| {
            for (c.filters, 0..) |*f, i| switch (f.dim) {
                .entry => if (!allowed[i][d.sess_entry[s]]) continue :sess,
                .exit => if (!allowed[i][d.sess_exit[s]]) continue :sess,
                .row => {},
            };
            row: for (d.sess_start[s]..d.sess_start[s + 1]) |r| {
                scanned += 1;
                if (need_ts and (d.ts[r] < p.lo or d.ts[r] >= p.hi)) continue;
                for (c.filters, 0..) |*f, i| switch (f.dim) {
                    .row => |x| if (!allowed[i][d.code(x, r, u)]) continue :row,
                    else => {},
                };
                const g: usize = switch (c.group) {
                    .none => 0,
                    .dim => |gd| switch (gd) {
                        .row => |x| d.code(x, r, u),
                        .entry => d.sess_entry[s],
                        .exit => d.sess_exit[s],
                    },
                    .time => blk: {
                        const b = c.bucket(d.ts[r]);
                        const e = try bucket_idx.getOrPut(a, b);
                        if (!e.found_existing) {
                            e.value_ptr.* = @intCast(bucket_vals.items.len);
                            try bucket_vals.append(a, b);
                            try m.append(a, .{});
                            try lastU.append(a, std.math.maxInt(u32));
                            try lastS.append(a, std.math.maxInt(u32));
                        }
                        break :blk e.value_ptr.*;
                    },
                };
                const x = &m.items[g];
                if (d.typ[r] == ev.type_pageview) {
                    x.pv += 1;
                    if (lastU.items[g] != u) {
                        lastU.items[g] = @intCast(u);
                        x.vis += 1;
                    }
                    if (lastS.items[g] != s) {
                        lastS.items[g] = @intCast(s);
                        x.ses += 1;
                        x.bnc += @intFromBool(d.sess_pv[s] == 1);
                        x.dur += d.sess_dur[s];
                    }
                } else x.ev += 1;
            }
        }
    }
    acc.scanned_rows += scanned;
    if (c.group == .time) {
        for (bucket_vals.items, 0..) |b, i| {
            const x = m.items[i];
            if (x.pv + x.ev > 0) try acc.addBucket(b, x);
        }
    } else {
        for (m.items, 0..) |x, i| if (x.pv + x.ev > 0) try acc.addKey(keys[i], x);
    }
}

// ---------------------------------------------------------------- results

pub const Row = struct { key: []const u8, bucket: i64, m: Metrics };

fn metricOf(o: OrderBy, x: Metrics) i64 {
    return switch (o) {
        .pageviews => x.pv,
        .visitors => x.vis,
        .sessions => x.ses,
        .events => x.ev,
    };
}

fn civil(days: i64) struct { y: i64, m: u32, d: u32 } {
    const z = days + 719468;
    const era = @divFloor(z, 146097);
    const doe = z - era * 146097;
    const yoe = @divFloor(doe - @divFloor(doe, 1460) + @divFloor(doe, 36524) - @divFloor(doe, 146096), 365);
    const doy = doe - (365 * yoe + @divFloor(yoe, 4) - @divFloor(yoe, 100));
    const mp = @divFloor(5 * doy + 2, 153);
    const d: u32 = @intCast(doy - @divFloor(153 * mp + 2, 5) + 1);
    const m: u32 = @intCast(if (mp < 10) mp + 3 else mp - 9);
    return .{ .y = yoe + era * 400 + @intFromBool(m <= 2), .m = m, .d = d };
}

pub fn bucketKey(a: Allocator, b: i64) ![]const u8 {
    const days = @divFloor(b, ev.day_us);
    const rem = b - days * ev.day_us;
    const cv = civil(days);
    const mins = @divFloor(rem, 60_000_000);
    return std.fmt.allocPrint(a, "{d:0>4}-{d:0>2}-{d:0>2}T{d:0>2}:{d:0>2}", .{ @as(u64, @intCast(cv.y)), cv.m, cv.d, @as(u64, @intCast(@divFloor(mins, 60))), @as(u64, @intCast(@mod(mins, 60))) });
}

pub fn finish(a: Allocator, c: *const Compiled, acc: *Acc) ![]Row {
    var rows: std.ArrayList(Row) = .empty;
    if (c.group == .time) {
        var it = acc.by_bucket.iterator();
        while (it.next()) |e| try rows.append(a, .{ .key = try bucketKey(a, e.key_ptr.*), .bucket = e.key_ptr.*, .m = e.value_ptr.* });
        std.mem.sort(Row, rows.items, {}, struct {
            fn f(_: void, x: Row, y: Row) bool {
                return x.bucket < y.bucket;
            }
        }.f);
    } else {
        var it = acc.by_key.iterator();
        while (it.next()) |e| try rows.append(a, .{ .key = e.key_ptr.*, .bucket = 0, .m = e.value_ptr.* });
        std.mem.sort(Row, rows.items, c.order, struct {
            fn f(o: OrderBy, x: Row, y: Row) bool {
                const mx = metricOf(o, x.m);
                const my = metricOf(o, y.m);
                if (mx != my) return mx > my;
                return std.mem.order(u8, x.key, y.key) == .lt;
            }
        }.f);
    }
    if (c.group == .none and rows.items.len == 0) try rows.append(a, .{ .key = "", .bucket = 0, .m = .{} });
    var out = rows.items;
    if (c.limit > 0 and out.len > c.limit) out = out[0..c.limit];
    for (out) |*r| {
        if (c.metrics & m_pageviews == 0) r.m.pv = 0;
        if (c.metrics & m_visitors == 0) r.m.vis = 0;
        if (c.metrics & m_sessions == 0) {
            r.m.ses = 0;
            r.m.bnc = 0;
            r.m.dur = 0;
        }
        if (c.metrics & m_events == 0) r.m.ev = 0;
    }
    return out;
}

pub fn writeJsonStr(b: *enc.Buf, a: Allocator, s: []const u8) !void {
    try b.append(a, '"');
    for (s) |ch| switch (ch) {
        '"' => try b.appendSlice(a, "\\\""),
        '\\' => try b.appendSlice(a, "\\\\"),
        '\n' => try b.appendSlice(a, "\\n"),
        '\r' => try b.appendSlice(a, "\\r"),
        '\t' => try b.appendSlice(a, "\\t"),
        0...8, 11, 12, 14...0x1f => try b.print(a, "\\u{x:0>4}", .{ch}),
        else => try b.append(a, ch),
    };
    try b.append(a, '"');
}

pub fn writeRows(b: *enc.Buf, a: Allocator, rows: []const Row) !void {
    try b.append(a, '[');
    for (rows, 0..) |r, i| {
        if (i > 0) try b.append(a, ',');
        try b.appendSlice(a, "{\"key\":");
        try writeJsonStr(b, a, r.key);
        try b.print(a, ",\"bucket\":{d},\"pageviews\":{d},\"visitors\":{d},\"sessions\":{d},\"bounces\":{d},\"duration_us\":{d},\"events\":{d}}}", .{ r.bucket, r.m.pv, r.m.vis, r.m.ses, r.m.bnc, r.m.dur, r.m.ev });
    }
    try b.append(a, ']');
}
