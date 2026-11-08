//! Per-day rollups, computed at compaction from a whole day:
//!  - one table per dimension (and entry/exit page): pageviews, events, visitors, sessions, bounces,
//!    duration per value;
//!  - 15-minute slot tables: pageviews and events per slot, and prefix/suffix tables of visitors,
//!    sessions, bounces and duration (the visitors etc. with a pageview in slots [0,k) or [k,96)).
//! Because visitor ids rotate daily and sessions end at midnight, per-day numbers add up exactly over
//! days; prefix/suffix tables answer local-day pieces of a UTC day for zones on a 15-minute grid.
const std = @import("std");
const enc = @import("enc.zig");
const ev = @import("event.zig");
const dayz = @import("day.zig");
const Allocator = std.mem.Allocator;

pub const nslots = 96;
pub const slot_us: i64 = 900_000_000;
pub const t_entry = ev.ndims - 1; // props (the last dim) has no table; its index is reused
pub const t_exit = ev.ndims;
pub const ntables = ev.ndims + 1;
pub const magic = "HBR2";
pub const nsecs = 1 + ntables; // section 0: day and slot tables; 1+t: table t
pub const dir_len = 8 + 4 * (nsecs + 1);

pub const Metrics = struct { pv: i64 = 0, ev: i64 = 0, vis: i64 = 0, ses: i64 = 0, bnc: i64 = 0, dur: i64 = 0 };

pub const Table = struct { keys: []const []const u8, m: []const Metrics };

pub const Rollup = struct {
    day: i64,
    pv_slot: [nslots]i64,
    ev_slot: [nslots]i64,
    pre: [nslots + 1]Metrics, // .vis/.ses/.bnc/.dur only
    suf: [nslots + 1]Metrics,
    tables: [ntables]Table,
    has: [ntables]bool = @splat(false),
};

pub fn tableIndex(name: []const u8) ?usize {
    if (std.mem.eql(u8, name, "entry_page")) return t_entry;
    if (std.mem.eql(u8, name, "exit_page")) return t_exit;
    if (std.mem.eql(u8, name, "props")) return null;
    return ev.dimIndex(name);
}

fn slotOf(ts: i64, day0: i64) usize {
    return @intCast(@divFloor(ts - day0, slot_us));
}

pub fn build(a: Allocator, d: *const dayz.Day) !Rollup {
    var r: Rollup = .{ .day = d.day, .pv_slot = @splat(0), .ev_slot = @splat(0), .pre = @splat(.{}), .suf = @splat(.{}), .tables = undefined };
    const day0 = d.day * ev.day_us;
    var umin: [nslots + 1]Metrics = @splat(.{});
    var umax: [nslots + 1]Metrics = @splat(.{});
    for (0..d.nusers) |u| {
        var ulo: usize = nslots;
        var uhi: usize = 0;
        for (d.user_sess[u]..d.user_sess[u + 1]) |s| {
            var lo: usize = nslots;
            var hi: usize = 0;
            for (d.sess_start[s]..d.sess_start[s + 1]) |row| {
                const sl = slotOf(d.ts[row], day0);
                if (d.typ[row] == ev.type_pageview) {
                    r.pv_slot[sl] += 1;
                    lo = @min(lo, sl);
                    hi = @max(hi, sl);
                } else r.ev_slot[sl] += 1;
            }
            if (lo < nslots) {
                const b: i64 = @intFromBool(d.sess_pv[s] == 1);
                umin[lo].ses += 1;
                umin[lo].bnc += b;
                umin[lo].dur += d.sess_dur[s];
                umax[hi].ses += 1;
                umax[hi].bnc += b;
                umax[hi].dur += d.sess_dur[s];
                ulo = @min(ulo, lo);
                uhi = @max(uhi, hi);
            }
        }
        if (ulo < nslots) {
            umin[ulo].vis += 1;
            umax[uhi].vis += 1;
        }
    }
    for (0..nslots) |k| {
        r.pre[k + 1] = add(r.pre[k], umin[k]);
    }
    var k: usize = nslots;
    while (k > 0) : (k -= 1) r.suf[k - 1] = add(r.suf[k], umax[k - 1]);
    for (0..ntables) |t| r.tables[t] = try buildTable(a, d, t);
    return r;
}

pub fn add(x: Metrics, y: Metrics) Metrics {
    return .{ .pv = x.pv + y.pv, .ev = x.ev + y.ev, .vis = x.vis + y.vis, .ses = x.ses + y.ses, .bnc = x.bnc + y.bnc, .dur = x.dur + y.dur };
}

fn buildTable(a: Allocator, d: *const dayz.Day, t: usize) !Table {
    const pathd = &d.dims[@intFromEnum(ev.Dim.path)];
    const dict = if (t == t_entry or t == t_exit) pathd.dict else d.dims[t].dict;
    const m = try a.alloc(Metrics, dict.len);
    @memset(m, .{});
    const lastU = try a.alloc(u32, dict.len);
    const lastS = try a.alloc(u32, dict.len);
    @memset(lastU, std.math.maxInt(u32));
    @memset(lastS, std.math.maxInt(u32));
    for (0..d.nusers) |u| {
        for (d.user_sess[u]..d.user_sess[u + 1]) |s| {
            for (d.sess_start[s]..d.sess_start[s + 1]) |row| {
                const c = if (t == t_entry) d.sess_entry[s] else if (t == t_exit) d.sess_exit[s] else d.code(t, row, u);
                const x = &m[c];
                if (d.typ[row] == ev.type_pageview) {
                    x.pv += 1;
                    if (lastU[c] != u) {
                        lastU[c] = @intCast(u);
                        x.vis += 1;
                    }
                    if (lastS[c] != s) {
                        lastS[c] = @intCast(s);
                        x.ses += 1;
                        x.bnc += @intFromBool(d.sess_pv[s] == 1);
                        x.dur += d.sess_dur[s];
                    }
                } else x.ev += 1;
            }
        }
    }
    var nk: usize = 0;
    for (m) |x| nk += @intFromBool(x.pv + x.ev > 0);
    const keys = try a.alloc([]const u8, nk);
    const out = try a.alloc(Metrics, nk);
    var j: usize = 0;
    for (m, 0..) |x, c| if (x.pv + x.ev > 0) {
        keys[j] = dict[c];
        out[j] = x;
        j += 1;
    };
    return .{ .keys = keys, .m = out };
}

fn putM(b: *enc.Buf, a: Allocator, x: Metrics, all: bool) !void {
    if (all) {
        try enc.putUvarint(b, a, @intCast(x.pv));
        try enc.putUvarint(b, a, @intCast(x.ev));
    }
    try enc.putUvarint(b, a, @intCast(x.vis));
    try enc.putUvarint(b, a, @intCast(x.ses));
    try enc.putUvarint(b, a, @intCast(x.bnc));
    try enc.putUvarint(b, a, @intCast(x.dur));
}

fn getM(b: []const u8, p: *usize, all: bool) !Metrics {
    var x: Metrics = .{};
    if (all) {
        x.pv = @intCast(try enc.uvarint32(b, p));
        x.ev = @intCast(try enc.uvarint32(b, p));
    }
    x.vis = @intCast(try enc.uvarint32(b, p));
    x.ses = @intCast(try enc.uvarint32(b, p));
    x.bnc = @intCast(try enc.uvarint32(b, p));
    const dur = try enc.uvarint(b, p);
    if (dur > 1 << 62) return error.BadEncoding;
    x.dur = @intCast(dur);
    return x;
}

pub const Encoded = struct { blob: []u8, offs: [nsecs + 1]u32 };

/// Sections behind a directory, so a reader fetches the slot tables plus only the tables it needs.
pub fn encode(a: Allocator, r: *const Rollup) !Encoded {
    var secs: [nsecs]enc.Buf = @splat(.empty);
    const b = &secs[0];
    try enc.putUvarint(b, a, 2);
    try enc.putVarint(b, a, r.day);
    for (r.pv_slot) |x| try enc.putUvarint(b, a, @intCast(x));
    for (r.ev_slot) |x| try enc.putUvarint(b, a, @intCast(x));
    for (r.pre) |x| try putM(b, a, x, false);
    for (r.suf) |x| try putM(b, a, x, false);
    for (r.tables, 0..) |t, i| {
        const tb = &secs[1 + i];
        try enc.putUvarint(tb, a, t.keys.len);
        for (t.keys, t.m) |k, x| {
            try enc.putStr(tb, a, k);
            try putM(tb, a, x, true);
        }
    }
    var total: usize = dir_len;
    for (secs) |x| total += x.items.len;
    const blob = try a.alloc(u8, total);
    @memcpy(blob[0..4], magic);
    std.mem.writeInt(u32, blob[4..8], nsecs, .little);
    var out: Encoded = .{ .blob = blob, .offs = undefined };
    var off: usize = dir_len;
    for (secs, 0..) |x, i| {
        out.offs[i] = @intCast(off);
        @memcpy(blob[off .. off + x.items.len], x.items);
        off += x.items.len;
    }
    out.offs[nsecs] = @intCast(off);
    for (out.offs, 0..) |o, i| std.mem.writeInt(u32, blob[8 + 4 * i ..][0..4], o, .little);
    return out;
}

pub fn split(blob: []const u8) enc.Error![nsecs]?[]const u8 {
    if (blob.len < dir_len or !std.mem.eql(u8, blob[0..4], magic)) return error.BadEncoding;
    if (std.mem.readInt(u32, blob[4..8], .little) != nsecs) return error.BadEncoding;
    var out: [nsecs]?[]const u8 = undefined;
    var prev: u32 = dir_len;
    for (0..nsecs) |i| {
        const o0 = std.mem.readInt(u32, blob[8 + 4 * i ..][0..4], .little);
        const o1 = std.mem.readInt(u32, blob[8 + 4 * (i + 1) ..][0..4], .little);
        if (o0 != prev or o1 < o0 or o1 > blob.len) return error.BadEncoding;
        out[i] = blob[o0..o1];
        prev = o1;
    }
    return out;
}

pub fn decode(a: Allocator, secs: [nsecs]?[]const u8) !Rollup {
    const b = secs[0] orelse return error.BadEncoding;
    var p: usize = 0;
    if (try enc.uvarint(b, &p) != 2) return error.BadEncoding;
    var r: Rollup = .{ .day = try enc.varint(b, &p), .pv_slot = undefined, .ev_slot = undefined, .pre = undefined, .suf = undefined, .tables = @splat(.{ .keys = &.{}, .m = &.{} }) };
    for (&r.pv_slot) |*x| x.* = @intCast(try enc.uvarint32(b, &p));
    for (&r.ev_slot) |*x| x.* = @intCast(try enc.uvarint32(b, &p));
    for (&r.pre) |*x| x.* = try getM(b, &p, false);
    for (&r.suf) |*x| x.* = try getM(b, &p, false);
    if (p != b.len) return error.BadEncoding;
    for (&r.tables, 0..) |*t, i| {
        const tb = secs[1 + i] orelse continue;
        var q: usize = 0;
        const n = try enc.uvarint32(tb, &q);
        if (n > tb.len) return error.BadEncoding;
        const keys = try a.alloc([]const u8, n);
        const m = try a.alloc(Metrics, n);
        for (keys, m) |*k, *x| {
            k.* = try enc.str(tb, &q);
            x.* = try getM(tb, &q, true);
        }
        if (q != tb.len) return error.BadEncoding;
        t.* = .{ .keys = keys, .m = m };
        r.has[i] = true;
    }
    return r;
}
