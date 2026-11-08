//! kz: the Zig kernel. `kz serve` speaks the JSON-lines protocol of `rstore serve` (ops open, query,
//! close), so one harness drives Zig, Go v3 and Rust B. Queries are Go `store.Query` objects; the
//! four kernel shapes are recognised, anything else is refused.
//!   kz serve                 JSON lines on stdin/stdout
//!   kz check DIR             read and CRC-check every section of every part
//!   kz unpackbench           unpack kernel throughput per mode and width
//! Env: HSTORE_THREADS (default 4), KZ_CPU=base (no v3 dispatch), KZ_UNPACK=generic|scalar|vector,
//!      KZ_BASEVEC=1 (@Vector unpack on the baseline path too), KZ_NOCRC=1.
const std = @import("std");
const Io = std.Io;
const store = @import("store.zig");
const kernels = @import("kernels.zig");
const enc = @import("enc.zig");
const dispatch = @import("dispatch.zig");
const Counting = @import("counting.zig").Counting;
var counting: ?*Counting = null;

const Filter = struct { dim: []const u8, op: []const u8, values: []const []const u8 };
const GoQuery = struct {
    site: []const u8 = "",
    from: i64 = 0,
    to: i64 = 0,
    tz: []const u8 = "",
    filters: ?[]const Filter = null,
    group_by: []const u8 = "",
    metrics: i64 = 0,
    order_by: []const u8 = "",
    limit: i64 = 0,
};
const Req = struct { op: []const u8, dir: []const u8 = "", q: ?GoQuery = null, use_rollups: ?bool = null };

fn classify(g: GoQuery) !kernels.Query {
    var q: kernels.Query = .{ .kind = .k1, .site = g.site, .from = g.from, .to = g.to, .tz = g.tz };
    const filters = g.filters orelse &.{};
    const plain = filters.len == 0 and (g.order_by.len == 0 or std.mem.eql(u8, g.order_by, "pageviews"));
    if (plain and std.mem.eql(u8, g.group_by, "path") and g.metrics == 1) {
        q.kind = .k1;
        q.limit = @intCast(@max(g.limit, 0));
        return q;
    }
    if (plain and g.group_by.len == 0 and g.metrics == 2) {
        q.kind = .k2;
        return q;
    }
    if (plain and std.mem.eql(u8, g.group_by, "time:hour") and g.metrics == 1) {
        q.kind = .k4;
        return q;
    }
    if (g.group_by.len == 0 and g.metrics == 3 and filters.len == 2) {
        var have: u2 = 0;
        for (filters) |f| {
            if (!std.mem.eql(u8, f.op, "eq") or f.values.len != 1) return error.Unsupported;
            if (std.mem.eql(u8, f.dim, "country")) {
                q.country = f.values[0];
                have |= 1;
            } else if (std.mem.eql(u8, f.dim, "path")) {
                q.path = f.values[0];
                have |= 2;
            } else return error.Unsupported;
        }
        if (have == 3) {
            q.kind = .k3;
            return q;
        }
    }
    return error.Unsupported;
}

fn writeStr(w: *Io.Writer, s: []const u8) !void {
    try w.writeByte('"');
    for (s) |c| switch (c) {
        '"' => try w.writeAll("\\\""),
        '\\' => try w.writeAll("\\\\"),
        0...0x1f => try w.print("\\u{x:0>4}", .{c}),
        else => try w.writeByte(c),
    };
    try w.writeByte('"');
}

fn writeResult(w: *Io.Writer, q: kernels.Query, r: kernels.Result, us: i64, allocs: u64) !void {
    try w.writeAll("{\"ok\":true,\"rows\":[");
    switch (q.kind) {
        .k1, .k4 => for (r.rows, 0..) |row, i| {
            if (i > 0) try w.writeByte(',');
            try w.writeAll("{\"Key\":");
            try writeStr(w, row.key);
            try w.print(",\"Pageviews\":{d},\"Visitors\":0}}", .{row.pageviews});
        },
        .k2, .k3 => try w.print("{{\"Key\":\"\",\"Pageviews\":{d},\"Visitors\":{d}}}", .{ r.pageviews, r.visitors }),
    }
    try w.print("],\"us\":{d},\"allocs\":{d}}}\n", .{ us, allocs });
}

fn writeErr(w: *Io.Writer, msg: []const u8) !void {
    try w.writeAll("{\"ok\":false,\"error\":");
    try writeStr(w, msg);
    try w.writeAll("}\n");
}

fn nowNs(io: Io) i96 {
    return Io.Timestamp.now(io, .awake).nanoseconds;
}

fn serve(gpa: std.mem.Allocator, io: Io, threads: usize) !void {
    var inbuf: [1 << 16]u8 = undefined;
    var outbuf: [1 << 16]u8 = undefined;
    var in = Io.File.stdin().readerStreaming(io, &inbuf);
    var outw = Io.File.stdout().writerStreaming(io, &outbuf);
    const out = &outw.interface;
    var st: ?*store.Store = null;
    var eng: kernels.Engine = undefined;
    // One arena per query: request parsing, plan and result; reset (keeping its pages) after each.
    var qarena: std.heap.ArenaAllocator = .init(gpa);
    defer qarena.deinit();
    while (try in.interface.takeDelimiter('\n')) |line| {
        defer _ = qarena.reset(.retain_capacity);
        const qa = qarena.allocator();
        if (std.mem.trim(u8, line, " \r\t").len == 0) continue;
        const req = std.json.parseFromSliceLeaky(Req, qa, line, .{ .ignore_unknown_fields = true }) catch |err| {
            try writeErr(out, @errorName(err));
            try out.flush();
            continue;
        };
        if (std.mem.eql(u8, req.op, "open")) {
            // Parts, dictionaries and the index live for the process (as in Go); no close is needed
            // for a benchmark, so a reopen simply leaks the old metadata.
            st = store.Store.open(gpa, io, req.dir) catch |err| {
                try writeErr(out, @errorName(err));
                try out.flush();
                continue;
            };
            eng = try kernels.Engine.init(st.?, threads);
            try out.writeAll("{\"ok\":true}\n");
        } else if (std.mem.eql(u8, req.op, "close")) {
            try out.writeAll("{\"ok\":true}\n");
        } else if (std.mem.eql(u8, req.op, "query")) {
            if (st == null or req.q == null) {
                try writeErr(out, "no store open or no query");
            } else if (classify(req.q.?)) |q| {
                const a0 = if (counting) |c| c.allocs.load(.monotonic) else 0;
                const t0 = nowNs(io);
                if (eng.run(qa, q)) |r| {
                    const us: i64 = @intCast(@divTrunc(nowNs(io) - t0, 1000));
                    const allocs = if (counting) |c| c.allocs.load(.monotonic) - a0 else 0;
                    try writeResult(out, q, r, us, allocs);
                } else |err| try writeErr(out, @errorName(err));
            } else |err| try writeErr(out, @errorName(err));
        } else try writeErr(out, "unknown op");
        try out.flush();
    }
    if (st) |s| {
        eng.deinit();
        s.deinit();
    }
}

fn check(gpa: std.mem.Allocator, io: Io, dir: []const u8) !void {
    const st = try store.Store.open(gpa, io, dir);
    var sb: store.SecBuf = .{};
    var nsec: usize = 0;
    var nz: usize = 0;
    var bytes: u64 = 0;
    var parts: usize = 0;
    for (st.sites.values()) |*s| for (s.parts.items) |*p| {
        parts += 1;
        for (p.secs, 0..) |sec, i| {
            _ = try store.readSec(gpa, io, p, i, &sb);
            nsec += 1;
            bytes += sec.clen;
            if (sec.zstd) nz += 1;
        }
    };
    if (sb.raw.len > 0) gpa.free(sb.raw);
    if (sb.dec.len > 0) gpa.free(sb.dec);
    defer st.deinit();
    std.debug.print("ok: {d} parts, {d} sections ({d} zstd), {d} bytes checked\n", .{ parts, nsec, nz, bytes });
}

fn unpackBench(gpa: std.mem.Allocator, io: Io) !void {
    const n: usize = 1 << 16;
    const vals = try gpa.alloc(u32, n);
    const p = try gpa.alloc(u8, n * 4 + 64);
    var prng = std.Random.DefaultPrng.init(1);
    for ([_]u32{ 1, 3, 8, 11, 16, 24, 32 }) |w| {
        // pack random w-bit values
        @memset(p, 0);
        var bit: usize = 0;
        for (0..n) |_| {
            const v: u64 = prng.random().int(u64) & ((@as(u64, 1) << @intCast(w)) - 1);
            var k: usize = 0;
            while (k < w) : (k += 1) {
                if ((v >> @intCast(k)) & 1 != 0) p[(bit + k) / 8] |= @as(u8, 1) << @intCast((bit + k) % 8);
            }
            bit += w;
        }
        const plen = enc.packedLen(n, w);
        std.debug.print("w={d:>2}", .{w});
        const Mode = struct { name: []const u8, m: enc.UnpackMode, lvl: dispatch.Level, bv: bool };
        const modes = [_]Mode{
            .{ .name = "generic", .m = .generic, .lvl = .base, .bv = false },
            .{ .name = "comptime", .m = .comptime_scalar, .lvl = .base, .bv = false },
            .{ .name = "vec-base", .m = .vector, .lvl = .base, .bv = true },
            .{ .name = "vec-v3", .m = .vector, .lvl = .v3, .bv = false },
        };
        const det = dispatch.detect();
        for (modes) |m| {
            if (m.lvl == .v3 and det != .v3) continue;
            enc.unpack_mode = m.m;
            dispatch.level = m.lvl;
            dispatch.base_vector = m.bv;
            var best: i96 = std.math.maxInt(i96);
            for (0..200) |_| {
                const t0 = nowNs(io);
                enc.unpack32(vals, p[0..plen], w, 7);
                best = @min(best, nowNs(io) - t0);
                std.mem.doNotOptimizeAway(vals[n - 1]);
            }
            const ns_per: f64 = @as(f64, @floatFromInt(best)) / @as(f64, @floatFromInt(n));
            std.debug.print("  {s} {d:.3}", .{ m.name, ns_per });
        }
        std.debug.print("  ns/value\n", .{});
    }
    enc.unpack_mode = .vector;
    dispatch.level = dispatch.detect();
}

pub fn main(init: std.process.Init) !void {
    var gpa = init.gpa;
    const io = init.io;
    const env = init.environ_map;
    var cnt: Counting = .{ .backing = gpa };
    if (env.get("KZ_COUNTALLOC") != null) {
        counting = &cnt;
        gpa = cnt.allocator();
    }
    dispatch.init(env.get("KZ_CPU"), env.get("KZ_BASEVEC"), env.get("KZ_CRC"));
    if (env.get("KZ_UNPACK")) |m| {
        if (std.mem.eql(u8, m, "generic")) enc.unpack_mode = .generic;
        if (std.mem.eql(u8, m, "scalar")) enc.unpack_mode = .comptime_scalar;
    }
    if (env.get("KZ_NOCRC") != null) store.crc_checks = false;
    const threads: usize = if (env.get("HSTORE_THREADS")) |t| try std.fmt.parseInt(usize, t, 10) else 4;
    var args = init.minimal.args.iterate();
    _ = args.next();
    const cmd = args.next() orelse "serve";
    if (std.mem.eql(u8, cmd, "serve")) return serve(gpa, io, @max(threads, 1));
    if (std.mem.eql(u8, cmd, "check")) return check(gpa, io, args.next() orelse return error.MissingDir);
    if (std.mem.eql(u8, cmd, "unpackbench")) return unpackBench(gpa, io);
    if (std.mem.eql(u8, cmd, "crcbench")) {
        const buf = try gpa.alloc(u8, 64 << 20);
        defer gpa.free(buf);
        for (buf, 0..) |*b, i| b.* = @truncate(i *% 2654435761);
        for ([_]bool{ true, false }) |hw| {
            dispatch.crc_hw = hw;
            const t0 = nowNs(io);
            const c = dispatch.crc32c(buf);
            const ns: f64 = @floatFromInt(nowNs(io) - t0);
            std.debug.print("crc32c {s}: {d:.2} GB/s ({x})\n", .{ if (hw) "sse4.2 (v3 object)" else "std generic (baseline)", 64.0 * 1048576.0 / ns, c });
        }
        return;
    }
    if (std.mem.eql(u8, cmd, "cpu")) {
        std.debug.print("dispatch level: {t}\n", .{dispatch.level});
        return;
    }
    return error.UnknownCommand;
}

test {
    _ = enc;
    _ = @import("tz.zig");
}
