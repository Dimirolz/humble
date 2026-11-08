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
pub const magic = "HBR1";

pub const Metrics = struct { pv: i64 = 0, ev: i64 = 0, vis: i64 = 0, ses: i64 = 0, bnc: i64 = 0, dur: i64 = 0 };

pub const Table = struct { keys: []const []const u8, m: []const Metrics };

pub const Rollup = struct {
    day: i64,
    pv_slot: [nslots]i64,
    ev_slot: [nslots]i64,
    pre: [nslots + 1]Metrics, // .vis/.ses/.bnc/.dur only
    suf: [nslots + 1]Metrics,
    tables: [ntables]Table,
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

pub fn encode(a: Allocator, r: *const Rollup) ![]u8 {
    var b: enc.Buf = .empty;
    try b.appendSlice(a, magic);
    try enc.putUvarint(&b, a, 1);
    try enc.putVarint(&b, a, r.day);
    for (r.pv_slot) |x| try enc.putUvarint(&b, a, @intCast(x));
    for (r.ev_slot) |x| try enc.putUvarint(&b, a, @intCast(x));
    for (r.pre) |x| try putM(&b, a, x, false);
    for (r.suf) |x| try putM(&b, a, x, false);
    for (r.tables) |t| {
        try enc.putUvarint(&b, a, t.keys.len);
        for (t.keys, t.m) |k, x| {
            try enc.putStr(&b, a, k);
            try putM(&b, a, x, true);
        }
    }
    return b.items;
}

pub fn decode(a: Allocator, b: []const u8) !Rollup {
    if (b.len < 4 or !std.mem.eql(u8, b[0..4], magic)) return error.BadEncoding;
    var p: usize = 4;
    if (try enc.uvarint(b, &p) != 1) return error.BadEncoding;
    var r: Rollup = .{ .day = try enc.varint(b, &p), .pv_slot = undefined, .ev_slot = undefined, .pre = undefined, .suf = undefined, .tables = undefined };
    for (&r.pv_slot) |*x| x.* = @intCast(try enc.uvarint32(b, &p));
    for (&r.ev_slot) |*x| x.* = @intCast(try enc.uvarint32(b, &p));
    for (&r.pre) |*x| x.* = try getM(b, &p, false);
    for (&r.suf) |*x| x.* = try getM(b, &p, false);
    for (&r.tables) |*t| {
        const n = try enc.uvarint32(b, &p);
        if (n > b.len) return error.BadEncoding;
        const keys = try a.alloc([]const u8, n);
        const m = try a.alloc(Metrics, n);
        for (keys, m) |*k, *x| {
            k.* = try enc.str(b, &p);
            x.* = try getM(b, &p, true);
        }
        t.* = .{ .keys = keys, .m = m };
    }
    if (p != b.len) return error.BadEncoding;
    return r;
}
