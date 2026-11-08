//! The four scan kernels over v3 parts, with Go v3's semantics (store/scan.go with rollups off):
//!   K1 top pages: pageviews by path, top N, ties by path ascending
//!   K2 visitors: exact distinct users with a pageview in the range
//!   K3 filtered: country = X AND path = Y -> pageviews and exact visitors
//!   K4 hourly series: pageviews per local wall-clock hour, DST-correct
//! Rows are events with from <= ts < to. Work is split by part (one site-day); workers pull parts
//! from an atomic counter.
//!
//! Memory: each worker owns a slab sized at open for the largest block (a FixedBufferAllocator
//! carves the block columns from it: no allocation per block) and an arena reset per query (group
//! state, bitsets). The caller's per-query arena holds the merged result.
const std = @import("std");
const Io = std.Io;
const store = @import("store.zig");
const enc = @import("enc.zig");
const tz = @import("tz.zig");

const Part = store.Part;
const day_us = store.day_us;
const hour_us: i64 = 3_600_000_000;

pub const Kind = enum { k1, k2, k3, k4 };

pub const Query = struct {
    kind: Kind,
    site: []const u8,
    from: i64,
    to: i64,
    tz: []const u8 = "",
    limit: usize = 10,
    country: []const u8 = "",
    path: []const u8 = "",
};

pub const Row = struct { key: []const u8, pageviews: u64 };

pub const Result = struct {
    rows: []Row = &.{}, // k1, k4
    pageviews: u64 = 0, // k3
    visitors: u64 = 0, // k2, k3
};

/// Per-part plan, filled on the calling thread before the workers start.
const PartPlan = struct {
    part: *Part,
    path_n: u32 = 0, // k1: path dictionary size
    cx: u32 = 0, // k3: codes of the filter values in this part
    py: u32 = 0,
    spans: [4]Span = undefined, // k4: the day's offsets
    n_spans: u8 = 0,
};

const Span = struct { end: i64, off: i64 };

const Block = struct {
    frows: []u32, // nf + 1
    typ: []u32,
    fuser: []u32,
    path: []u32,
    country: []u32,
    sel: []u32,
    a64: []u64,
    b64: []u64,
    ts64: []u64,
    first: []i64,
    ts: []i64,
};

pub const Worker = struct {
    gpa: std.mem.Allocator,
    io: Io,
    slab: []align(64) u8,
    sb: store.SecBuf = .{},
    arena: std.heap.ArenaAllocator,
    blk: Block = undefined,
    // per query
    counts: []u64 = &.{}, // k1: per path code of the current part
    groups: std.StringHashMapUnmanaged(u64) = .empty, // k1: per path string
    hours: []u64 = &.{}, // k4: per global hour slot
    bits: []u64 = &.{}, // k2/k3: dense visitor bitset
    pv: u64 = 0,
    err: ?anyerror = null,

    fn init(gpa: std.mem.Allocator, io: Io, max_rows: usize, max_frags: usize) !Worker {
        // Exact sizes of the block columns, carved by a FixedBufferAllocator.
        const u32s = (max_frags + 1) + max_rows * 4 + max_frags;
        const u64s = max_frags * 2 + max_rows * 2 + max_frags;
        const size = u32s * 4 + u64s * 8 + 16 * 64;
        const w: Worker = .{ .gpa = gpa, .io = io, .slab = try gpa.alignedAlloc(u8, .@"64", size), .arena = .init(gpa) };
        return w;
    }

    fn carve(w: *Worker, max_rows: usize, max_frags: usize) !void {
        var fba: std.heap.FixedBufferAllocator = .init(w.slab);
        const a = fba.allocator();
        w.blk = .{
            .frows = try a.alloc(u32, max_frags + 1),
            .typ = try a.alloc(u32, max_rows),
            .fuser = try a.alloc(u32, max_frags),
            .path = try a.alloc(u32, max_rows),
            .country = try a.alloc(u32, max_rows),
            .sel = try a.alloc(u32, max_rows),
            .a64 = try a.alloc(u64, max_frags),
            .b64 = try a.alloc(u64, max_frags),
            .ts64 = try a.alloc(u64, max_rows),
            .first = try a.alloc(i64, max_frags),
            .ts = try a.alloc(i64, max_rows),
        };
    }
};

pub const Engine = struct {
    st: *store.Store,
    workers: []Worker,
    threads: usize,

    pub fn init(st: *store.Store, threads: usize) !Engine {
        var max_rows: usize = 1;
        var max_frags: usize = 1;
        for (st.sites.values()) |*s| for (s.parts.items) |*p| for (p.blocks) |b| {
            max_rows = @max(max_rows, b.rows);
            max_frags = @max(max_frags, b.frags);
        };
        const ws = try st.gpa.alloc(Worker, threads);
        for (ws) |*w| {
            w.* = try Worker.init(st.gpa, st.io, max_rows, max_frags);
            try w.carve(max_rows, max_frags);
        }
        return .{ .st = st, .workers = ws, .threads = threads };
    }

    pub fn deinit(e: *Engine) void {
        for (e.workers) |*w| {
            w.arena.deinit();
            e.st.gpa.free(w.slab);
            if (w.sb.raw.len > 0) e.st.gpa.free(w.sb.raw);
            if (w.sb.dec.len > 0) e.st.gpa.free(w.sb.dec);
        }
        e.st.gpa.free(e.workers);
    }

    /// Runs one kernel. Result memory comes from `qa` (the caller's per-query arena).
    pub fn run(e: *Engine, qa: std.mem.Allocator, q: Query) !Result {
        const st = e.st;
        const site = st.site(q.site) orelse return emptyResult(q);
        if (q.to <= q.from) return emptyResult(q);
        const first_day = @divFloor(q.from, day_us);
        const last_day = @divFloor(q.to - 1, day_us);
        // Plan: the parts in range, with their dictionaries and codes resolved here, once.
        var plans: std.ArrayList(PartPlan) = .empty;
        var zone: *const tz.Zone = &tz.utc;
        if (q.kind == .k4) zone = try st.zone(site, q.tz);
        if (q.kind == .k2 or q.kind == .k3) try st.ensureIndex(site);
        for (site.parts.items) |*p| {
            if (p.day < first_day or p.day > last_day) continue;
            var pl: PartPlan = .{ .part = p };
            switch (q.kind) {
                .k1 => pl.path_n = @intCast((try st.dict(p, store.dim_path)).n()),
                .k3 => {
                    pl.cx = (try st.dict(p, store.dim_country)).find(q.country) orelse continue;
                    pl.py = (try st.dict(p, store.dim_path)).find(q.path) orelse continue;
                },
                .k4 => {
                    // Go's zoneSpans over the UTC day.
                    const d0 = p.day * day_us;
                    var t = d0;
                    while (t < d0 + day_us) {
                        if (pl.n_spans == pl.spans.len) return error.Unsupported;
                        const l = zone.lookup(@divFloor(t, 1_000_000));
                        var end = d0 + day_us;
                        if (l.end != tz.omega and l.end * 1_000_000 < end) end = l.end * 1_000_000;
                        pl.spans[pl.n_spans] = .{ .end = end, .off = @as(i64, l.off) * 1_000_000 };
                        pl.n_spans += 1;
                        t = end;
                    }
                },
                .k2 => {},
            }
            try plans.append(qa, pl);
        }
        // Global hour slots for k4: local hours from (from - 30h) on, offsets are within +-26h.
        const lo_local = (@divFloor(q.from, hour_us) - 30) * hour_us;
        const n_hours: usize = @intCast(@divFloor(q.to - q.from, hour_us) + 64);
        const nt = @min(e.threads, @max(plans.items.len, 1));
        for (e.workers[0..nt]) |*w| {
            _ = w.arena.reset(.retain_capacity);
            const a = w.arena.allocator();
            w.err = null;
            w.pv = 0;
            w.groups = .empty;
            w.counts = &.{};
            switch (q.kind) {
                .k1 => {},
                .k2, .k3 => {
                    w.bits = try a.alloc(u64, site.n_dense / 64 + 1);
                    @memset(w.bits, 0);
                },
                .k4 => {
                    w.hours = try a.alloc(u64, n_hours);
                    @memset(w.hours, 0);
                },
            }
        }
        var ctx: Ctx = .{ .q = &q, .plans = plans.items, .lo_local = lo_local, .st = st };
        if (nt <= 1) {
            workerMain(&ctx, &e.workers[0]);
        } else {
            var g: Io.Group = .init;
            for (e.workers[1..nt]) |*w| g.async(st.io, workerMain, .{ &ctx, w });
            workerMain(&ctx, &e.workers[0]);
            try g.await(st.io);
        }
        for (e.workers[0..nt]) |*w| if (w.err) |err| return err;
        return merge(qa, q, e.workers[0..nt], lo_local, n_hours);
    }
};

fn emptyResult(q: Query) Result {
    _ = q;
    return .{};
}

const Ctx = struct {
    q: *const Query,
    plans: []PartPlan,
    next: std.atomic.Value(usize) = .init(0),
    lo_local: i64,
    st: *store.Store,
};

fn workerMain(ctx: *Ctx, w: *Worker) void {
    while (true) {
        const i = ctx.next.fetchAdd(1, .monotonic);
        if (i >= ctx.plans.len) return;
        scanPart(ctx, w, &ctx.plans[i]) catch |err| {
            w.err = err;
            return;
        };
    }
}

fn maxOf(v: []const u32) u32 {
    var m: u32 = 0;
    for (v) |x| m = @max(m, x);
    return m;
}

fn col32(w: *Worker, p: *const Part, bi: usize, c: usize, out: []u32) !void {
    const raw = try store.readSec(w.gpa, w.io, p, p.blockSec(bi, c), &w.sb);
    try enc.decodeU32s(raw, out);
}

fn col64(w: *Worker, p: *const Part, bi: usize, c: usize, out: []u64) !void {
    const raw = try store.readSec(w.gpa, w.io, p, p.blockSec(bi, c), &w.sb);
    try enc.decodeU64s(raw, out);
}

fn scanPart(ctx: *Ctx, w: *Worker, pl: *PartPlan) !void {
    const q = ctx.q;
    const p = pl.part;
    const day0 = p.day * day_us;
    const whole = q.from <= day0 and q.to >= day0 + day_us;
    const need_ts = !whole or q.kind == .k4;
    const from = q.from;
    const to = q.to;
    if (q.kind == .k1) {
        w.counts = try w.arena.allocator().realloc(w.counts, pl.path_n);
        @memset(w.counts, 0);
    }
    const B = &w.blk;
    for (p.blocks, 0..) |info, bi| {
        const rows = info.rows;
        const nf = info.frags;
        // fragments: row counts -> offsets
        const frows = B.frows[0 .. nf + 1];
        try col32(w, p, bi, store.c_frows, B.typ[0..nf]);
        var sum: u64 = 0;
        var zero = false;
        frows[0] = 0;
        for (B.typ[0..nf], 0..) |cnt, f| {
            sum += cnt;
            zero = zero or cnt == 0;
            frows[f + 1] = @truncate(sum);
        }
        if (sum != rows or zero) return error.PartCorrupt;

        // k3: filters first, over the codes alone
        var sel: []u32 = &.{};
        var sparse = false;
        if (q.kind == .k3) {
            const country = B.country[0..rows];
            try col32(w, p, bi, store.c_dim0 + store.dim_country, country);
            sel = B.sel[0..selectEq(B.sel, country, pl.cx)];
            if (sel.len == 0) continue;
            const path = B.path[0..rows];
            const raw = try store.readSec(w.gpa, w.io, p, p.blockSec(bi, store.c_dim0 + store.dim_path), &w.sb);
            if (sel.len < rows / 8) {
                _ = try enc.decodeU32sAt(raw, path, sel);
            } else try enc.decodeU32s(raw, path);
            sel = sel[0..refineEq(sel, path, pl.py)];
            if (sel.len == 0) continue;
            sparse = sel.len < rows / 8;
        }

        const typ = B.typ[0..rows];
        {
            const raw = try store.readSec(w.gpa, w.io, p, p.blockSec(bi, store.c_typ), &w.sb);
            const m = if (sparse) try enc.decodeU32sAt(raw, typ, sel) else blk: {
                try enc.decodeU32s(raw, typ);
                break :blk maxOf(typ);
            };
            if (m > 1) return error.PartCorrupt;
        }

        var ts: []i64 = &.{};
        if (need_ts) {
            try col64(w, p, bi, store.c_ffirst, B.a64[0..nf]);
            try col64(w, p, bi, store.c_fdur, B.b64[0..nf]);
            var over: u64 = 0;
            for (B.a64[0..nf], B.b64[0..nf], B.first[0..nf]) |a, d, *f| {
                over |= a | d | (a +% d);
                if (a +% d >= @as(u64, @intCast(day_us))) over = 1 << 63;
                f.* = day0 + @as(i64, @bitCast(a));
            }
            if (over >> 62 != 0) return error.PartCorrupt;
            try col64(w, p, bi, store.c_ts, B.ts64[0..rows]);
            ts = B.ts[0..rows];
            for (0..nf) |f| {
                var cur = B.first[f];
                for (frows[f]..frows[f + 1]) |r| {
                    const d = B.ts64[r];
                    if (d >= @as(u64, @intCast(day_us))) return error.PartCorrupt;
                    cur += @intCast(d);
                    ts[r] = cur;
                }
                if (cur >= day0 + day_us) return error.PartCorrupt;
            }
        }

        var fuser: []u32 = &.{};
        if (q.kind == .k2 or q.kind == .k3) {
            fuser = B.fuser[0..nf];
            try col32(w, p, bi, store.c_fuser, fuser);
            var u: u64 = 0;
            for (fuser) |*x| {
                u += x.*;
                if (u >= p.n_users) return error.PartCorrupt;
                x.* = @intCast(u);
            }
        }

        switch (q.kind) {
            .k1 => {
                const path = B.path[0..rows];
                try col32(w, p, bi, store.c_dim0 + store.dim_path, path);
                if (maxOf(path) >= pl.path_n) return error.PartCorrupt;
                const counts = w.counts;
                if (whole) {
                    for (path, typ) |c, t| counts[c] += @intFromBool(t == 0);
                } else {
                    for (path, typ, ts) |c, t, x| counts[c] += @intFromBool(t == 0 and x >= from and x < to);
                }
            },
            .k2 => {
                const dense = p.dense;
                for (0..nf) |f| {
                    const a = frows[f];
                    const z = frows[f + 1];
                    var any = false;
                    if (whole) {
                        for (typ[a..z]) |t| any = any or t == 0;
                    } else {
                        for (typ[a..z], ts[a..z]) |t, x| any = any or (t == 0 and x >= from and x < to);
                    }
                    if (any) setBit(w.bits, dense[fuser[f]]);
                }
            },
            .k3 => {
                const dense = p.dense;
                var f: usize = 0;
                var pv: u64 = 0;
                for (sel) |r| {
                    while (frows[f + 1] <= r) f += 1;
                    const ok = typ[r] == 0 and (whole or (ts[r] >= from and ts[r] < to));
                    if (ok) {
                        pv += 1;
                        setBit(w.bits, dense[fuser[f]]);
                    }
                }
                w.pv += pv;
            },
            .k4 => {
                const hours = w.hours;
                const lo = ctx.lo_local;
                if (pl.n_spans == 1) {
                    const base = pl.spans[0].off - lo;
                    for (typ, ts) |t, x| {
                        if (t == 0 and x >= from and x < to) {
                            hours[@intCast(@divFloor(x + base, hour_us))] += 1;
                        }
                    }
                } else {
                    const spans = pl.spans[0..pl.n_spans];
                    for (typ, ts) |t, x| {
                        if (t == 0 and x >= from and x < to) {
                            var off = spans[spans.len - 1].off;
                            for (spans) |sp| if (x < sp.end) {
                                off = sp.off;
                                break;
                            };
                            hours[@intCast(@divFloor(x + off - lo, hour_us))] += 1;
                        }
                    }
                }
            },
        }
    }
    if (q.kind == .k1) {
        const d = p.dicts[store.dim_path].?;
        const a = w.arena.allocator();
        for (w.counts, 0..) |c, code| {
            if (c == 0) continue;
            const gop = try w.groups.getOrPut(a, d.get(code));
            if (!gop.found_existing) gop.value_ptr.* = 0;
            gop.value_ptr.* += c;
        }
    }
}

inline fn setBit(bits: []u64, g: u32) void {
    bits[g >> 6] |= @as(u64, 1) << @intCast(g & 63);
}

/// Branchless selection: write every row number, advance only on a match.
fn selectEq(sel: []u32, codes: []const u32, want: u32) usize {
    var n: usize = 0;
    for (codes, 0..) |c, r| {
        sel[n] = @intCast(r);
        n += @intFromBool(c == want);
    }
    return n;
}

fn refineEq(sel: []u32, codes: []const u32, want: u32) usize {
    var n: usize = 0;
    for (sel) |r| {
        sel[n] = r;
        n += @intFromBool(codes[r] == want);
    }
    return n;
}

fn merge(qa: std.mem.Allocator, q: Query, ws: []Worker, lo_local: i64, n_hours: usize) !Result {
    var res: Result = .{};
    switch (q.kind) {
        .k1 => {
            var all: std.StringHashMapUnmanaged(u64) = .empty;
            for (ws) |*w| {
                var it = w.groups.iterator();
                while (it.next()) |kv| {
                    const gop = try all.getOrPut(qa, kv.key_ptr.*);
                    if (!gop.found_existing) gop.value_ptr.* = 0;
                    gop.value_ptr.* += kv.value_ptr.*;
                }
            }
            const rows = try qa.alloc(Row, all.count());
            var it = all.iterator();
            var i: usize = 0;
            while (it.next()) |kv| : (i += 1) rows[i] = .{ .key = kv.key_ptr.*, .pageviews = kv.value_ptr.* };
            std.mem.sort(Row, rows, {}, struct {
                fn better(_: void, a: Row, b: Row) bool {
                    if (a.pageviews != b.pageviews) return a.pageviews > b.pageviews;
                    return std.mem.order(u8, a.key, b.key) == .lt;
                }
            }.better);
            res.rows = rows[0..@min(rows.len, if (q.limit == 0) rows.len else q.limit)];
        },
        .k2, .k3 => {
            const bits = ws[0].bits;
            for (ws[1..]) |*w| for (bits, w.bits) |*a, b| {
                a.* |= b;
            };
            var n: u64 = 0;
            for (bits) |x| n += @popCount(x);
            res.visitors = n;
            for (ws) |*w| res.pageviews += w.pv;
        },
        .k4 => {
            const hours = ws[0].hours;
            for (ws[1..]) |*w| for (hours, w.hours) |*a, b| {
                a.* += b;
            };
            var rows: std.ArrayList(Row) = .empty;
            for (hours[0..n_hours], 0..) |c, slot| {
                if (c == 0) continue;
                const b = lo_local + @as(i64, @intCast(slot)) * hour_us;
                try rows.append(qa, .{ .key = try formatBucket(qa, b), .pageviews = c });
            }
            res.rows = rows.items;
        },
    }
    return res;
}

/// Go: time.UnixMicro(b).UTC().Format("2006-01-02T15:04")
pub fn formatBucket(a: std.mem.Allocator, b: i64) ![]const u8 {
    const days = @divFloor(b, day_us);
    const rem = b - days * day_us;
    const c = tz.civilFromDays(days);
    const mins = @divFloor(rem, 60_000_000);
    return std.fmt.allocPrint(a, "{d:0>4}-{d:0>2}-{d:0>2}T{d:0>2}:{d:0>2}", .{
        @as(u64, @intCast(c.y)), c.m, c.d, @as(u64, @intCast(@divFloor(mins, 60))), @as(u64, @intCast(@mod(mins, 60))),
    });
}
