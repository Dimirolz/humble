//! The core's whole surface: one call(op, request) -> response, the same for every host (Wasm in
//! Workers and browsers, wazero in Go, the native CLI). A message is
//!   u32 json_len | json | u32 nbuf | u32 len[nbuf] | bufs...      (little-endian)
//! Ops: 1 ingest, 2 compact, 3 plan, 4 execute, 5 info, 6 events (day blob -> framed events).
const std = @import("std");
const enc = @import("enc.zig");
const ev = @import("event.zig");
const dayz = @import("day.zig");
const roll = @import("rollup.zig");
const query = @import("query.zig");
const ingest = @import("ingest.zig");
const Allocator = std.mem.Allocator;

pub const version = "humble-core 0.1.0";

/// Backs the per-day scratch arena of execute (decoded columns are freed after each day).
pub var backing: Allocator = std.heap.page_allocator;

pub const Msg = struct { json: []const u8, bufs: []const []const u8 };

pub fn parseMsg(a: Allocator, b: []const u8) !Msg {
    if (b.len < 8) return error.BadMessage;
    const jl = std.mem.readInt(u32, b[0..4], .little);
    if (jl > b.len - 8) return error.BadMessage;
    const json = b[4 .. 4 + jl];
    var p: usize = 4 + jl;
    const n = std.mem.readInt(u32, b[p..][0..4], .little);
    p += 4;
    if (n > (b.len - p) / 4) return error.BadMessage;
    const bufs = try a.alloc([]const u8, n);
    var q = p + 4 * n;
    for (0..n) |i| {
        const l = std.mem.readInt(u32, b[p + 4 * i ..][0..4], .little);
        if (l > b.len - q) return error.BadMessage;
        bufs[i] = b[q .. q + l];
        q += l;
    }
    if (q != b.len) return error.BadMessage;
    return .{ .json = json, .bufs = bufs };
}

pub fn writeMsg(a: Allocator, json: []const u8, bufs: []const []const u8) ![]u8 {
    var total: usize = 8 + json.len + 4 * bufs.len;
    for (bufs) |x| total += x.len;
    const out = try a.alloc(u8, total);
    std.mem.writeInt(u32, out[0..4], @intCast(json.len), .little);
    @memcpy(out[4 .. 4 + json.len], json);
    var p = 4 + json.len;
    std.mem.writeInt(u32, out[p..][0..4], @intCast(bufs.len), .little);
    p += 4;
    for (bufs) |x| {
        std.mem.writeInt(u32, out[p..][0..4], @intCast(x.len), .little);
        p += 4;
    }
    for (bufs) |x| {
        @memcpy(out[p .. p + x.len], x);
        p += x.len;
    }
    return out;
}

pub const Result = struct { ok: bool, out: []const u8 };

pub fn call(a: Allocator, op: u32, req: []const u8) Result {
    const r = dispatch(a, op, req) catch |err| {
        var b: enc.Buf = .empty;
        b.appendSlice(a, "{\"error\":\"") catch return .{ .ok = false, .out = &.{} };
        b.appendSlice(a, @errorName(err)) catch {};
        b.appendSlice(a, "\"}") catch {};
        const out = writeMsg(a, b.items, &.{}) catch &.{};
        return .{ .ok = false, .out = out };
    };
    return .{ .ok = true, .out = r };
}

const jopt: std.json.ParseOptions = .{ .ignore_unknown_fields = true, .allocate = .alloc_if_needed };

fn dispatch(a: Allocator, op: u32, req: []const u8) ![]u8 {
    const m = try parseMsg(a, req);
    return switch (op) {
        1 => opIngest(a, m),
        2 => opCompact(a, m),
        3 => opPlan(a, m),
        4 => opExecute(a, m),
        5 => writeMsg(a, "{\"version\":\"" ++ version ++ "\",\"ncols\":" ++ std.fmt.comptimePrint("{d}", .{dayz.ncols}) ++ "}", &.{}),
        6 => opEvents(a, m),
        else => error.UnknownOp,
    };
}

fn opIngest(a: Allocator, m: Msg) ![]u8 {
    const f = try std.json.parseFromSliceLeaky(ingest.Facts, a, m.json, jopt);
    const e = try ingest.build(a, f);
    var b: enc.Buf = .empty;
    try ev.encode(&b, a, &e);
    var j: enc.Buf = .empty;
    try j.appendSlice(a, "{\"site\":");
    try query.writeJsonStr(&j, a, e.site);
    try j.print(a, ",\"day\":{d},\"type\":{d},\"ts\":{d}}}", .{ ev.dayOf(e.ts), e.typ, e.ts });
    return writeMsg(a, j.items, &.{b.items});
}

const CompactReq = struct { site: []const u8, day: i64 };

fn opCompact(a: Allocator, m: Msg) ![]u8 {
    const r = try std.json.parseFromSliceLeaky(CompactReq, a, m.json, jopt);
    if (m.bufs.len != 2) return error.BadMessage;
    var evs: std.ArrayList(ev.Event) = .empty;
    if (m.bufs[0].len > 0) {
        const old = try dayz.decode(a, try dayz.splitBlob(m.bufs[0]));
        if (old.day != r.day or !std.mem.eql(u8, old.site, r.site)) return error.WrongSiteOrDay;
        try dayz.toEvents(a, &old, &evs);
    }
    try evs.appendSlice(a, try ev.decodeFramed(a, m.bufs[1]));
    const d = try dayz.build(a, r.site, r.day, evs.items);
    const e = try dayz.encode(a, &d);
    const ru = try roll.build(a, &d);
    const re = try roll.encode(a, &ru);
    const rb = re.blob;
    var j: enc.Buf = .empty;
    try j.print(a, "{{\"n\":{d},\"visitors\":{d},\"sessions\":{d},\"offs\":[", .{ d.n, d.nusers, d.nsess });
    for (e.offs, 0..) |o, i| try j.print(a, "{s}{d}", .{ if (i > 0) "," else "", o });
    try j.appendSlice(a, "],\"roffs\":[");
    for (re.offs, 0..) |o, i| try j.print(a, "{s}{d}", .{ if (i > 0) "," else "", o });
    try j.print(a, "],\"blob_len\":{d},\"rollup_len\":{d}}}", .{ e.blob.len, rb.len });
    return writeMsg(a, j.items, &.{ e.blob, rb });
}

fn opEvents(a: Allocator, m: Msg) ![]u8 {
    if (m.bufs.len != 1) return error.BadMessage;
    const d = try dayz.decode(a, try dayz.splitBlob(m.bufs[0]));
    var evs: std.ArrayList(ev.Event) = .empty;
    try dayz.toEvents(a, &d, &evs);
    var b: enc.Buf = .empty;
    var one: enc.Buf = .empty;
    for (evs.items) |*e| {
        one.clearRetainingCapacity();
        try ev.encode(&one, a, e);
        var h: [4]u8 = undefined;
        std.mem.writeInt(u32, &h, @intCast(one.items.len), .little);
        try b.appendSlice(a, &h);
        try b.appendSlice(a, one.items);
    }
    return writeMsg(a, "{}", &.{b.items});
}

const PlanReq = struct { queries: []const query.QueryIn, days: []const query.DayAvail, use_rollups: bool = true };

fn inRange(c: *const query.Compiled, day: i64) bool {
    return c.from < c.to and day >= ev.dayOf(c.from) and day <= ev.dayOf(c.to - 1);
}

fn opPlan(a: Allocator, m: Msg) ![]u8 {
    const r = try std.json.parseFromSliceLeaky(PlanReq, a, m.json, jopt);
    const cs = try a.alloc(query.Compiled, r.queries.len);
    for (r.queries, 0..) |q, i| cs[i] = try query.compile(a, q);
    var j: enc.Buf = .empty;
    try j.appendSlice(a, "{\"days\":[");
    var first = true;
    for (r.days) |av| {
        var rsec: [roll.nsecs]bool = @splat(false);
        var need: [dayz.ncols]bool = @splat(false);
        var any = false;
        for (cs) |*c| {
            if (!inRange(c, av.day)) continue;
            any = true;
            switch (try query.modeFor(a, c, av, r.use_rollups)) {
                .rollup => for (try query.rollupSections(a, c, av.day)) |sec| {
                    rsec[sec] = true;
                },
                .scan => for (try query.scanCols(a, c, av.day)) |ci| {
                    need[ci] = true;
                },
                .merge => need = @splat(true),
            }
        }
        if (!any) continue;
        if (!av.blob) need = @splat(false);
        try j.print(a, "{s}{{\"day\":{d},\"tail\":{},\"rollup\":[", .{ if (first) "" else ",", av.day, av.tail });
        first = false;
        var k: usize = 0;
        for (rsec, 0..) |x, si| if (x) {
            try j.print(a, "{s}{d}", .{ if (k > 0) "," else "", si });
            k += 1;
        };
        try j.appendSlice(a, "],\"cols\":[");
        k = 0;
        for (need, 0..) |x, ci| if (x) {
            try j.print(a, "{s}{d}", .{ if (k > 0) "," else "", ci });
            k += 1;
        };
        try j.appendSlice(a, "]}");
    }
    try j.appendSlice(a, "]}");
    return writeMsg(a, j.items, &.{});
}

const ExecDay = struct { day: i64, rollup: []const u32 = &.{}, tail: bool = false, cols: []const u32 = &.{} };
const ExecReq = struct { queries: []const query.QueryIn, days: []const ExecDay, use_rollups: bool = true };

fn opExecute(a: Allocator, m: Msg) ![]u8 {
    const r = try std.json.parseFromSliceLeaky(ExecReq, a, m.json, jopt);
    const cs = try a.alloc(query.Compiled, r.queries.len);
    const accs = try a.alloc(query.Acc, r.queries.len);
    for (r.queries, 0..) |q, i| {
        cs[i] = try query.compile(a, q);
        accs[i] = .{ .a = a };
    }
    var bi: usize = 0;
    var scratch: std.heap.ArenaAllocator = .init(backing);
    defer scratch.deinit();
    for (r.days) |xd| {
        defer _ = scratch.reset(.retain_capacity);
        const t = scratch.allocator();
        var rollup: ?roll.Rollup = null;
        if (xd.rollup.len > 0) {
            var secs: [roll.nsecs]?[]const u8 = @splat(null);
            for (xd.rollup) |si| {
                if (si >= roll.nsecs or bi >= m.bufs.len) return error.BadMessage;
                secs[si] = m.bufs[bi];
                bi += 1;
            }
            rollup = try roll.decode(t, secs);
            if (rollup.?.day != xd.day) return error.BadMessage;
        }
        var cols: [dayz.ncols]?[]const u8 = @splat(null);
        for (xd.cols) |ci| {
            if (ci >= dayz.ncols or bi >= m.bufs.len) return error.BadMessage;
            cols[ci] = m.bufs[bi];
            bi += 1;
        }
        var day: ?dayz.Day = null;
        if (xd.tail) {
            if (bi >= m.bufs.len) return error.BadMessage;
            const tail = try ev.decodeFramed(t, m.bufs[bi]);
            bi += 1;
            var evs: std.ArrayList(ev.Event) = .empty;
            if (xd.cols.len > 0) {
                const old = try dayz.decode(t, cols);
                try dayz.toEvents(t, &old, &evs);
            }
            const site = if (cs.len > 0) cs[0].site else "";
            for (tail) |e| if (std.mem.eql(u8, e.site, site) and ev.dayOf(e.ts) == xd.day) try evs.append(t, e);
            day = try dayz.build(t, site, xd.day, evs.items);
        } else if (xd.cols.len > 0) {
            day = try dayz.decode(t, cols);
            if (day.?.day != xd.day) return error.BadMessage;
        }
        for (cs, accs) |*c, *acc| {
            if (!inRange(c, xd.day)) continue;
            const av: query.DayAvail = .{ .day = xd.day, .blob = xd.cols.len > 0, .rollup = rollup != null, .tail = xd.tail };
            switch (try query.modeFor(t, c, av, r.use_rollups)) {
                .rollup => try query.applyRollup(t, c, &rollup.?, acc),
                .scan, .merge => |md| {
                    if (day) |*d| {
                        if (!std.mem.eql(u8, d.site, c.site)) return error.BadMessage;
                        if (md == .merge) acc.merge_days += 1 else acc.scan_days += 1;
                        try query.scanDay(t, c, d, acc);
                    }
                },
            }
        }
    }
    if (bi != m.bufs.len) return error.BadMessage;
    var j: enc.Buf = .empty;
    try j.appendSlice(a, "{\"results\":[");
    for (cs, accs, 0..) |*c, *acc, i| {
        if (i > 0) try j.append(a, ',');
        const rows = try query.finish(a, c, acc);
        try j.appendSlice(a, "{\"rows\":");
        try query.writeRows(&j, a, rows);
        try j.print(a, ",\"stats\":{{\"rollup_days\":{d},\"scan_days\":{d},\"merge_days\":{d},\"scanned_rows\":{d}}}}}", .{ acc.rollup_days, acc.scan_days, acc.merge_days, acc.scanned_rows });
    }
    try j.appendSlice(a, "]}");
    return writeMsg(a, j.items, &.{});
}
