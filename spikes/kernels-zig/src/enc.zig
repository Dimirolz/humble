//! Varints and the integer column encodings of part format v3 (Go: store/enc.go).
//! Every decoder is total: arbitrary bytes give an error or values, never UB.
const std = @import("std");
const simd = @import("simd.zig");
const dispatch = @import("dispatch.zig");

pub const Error = error{BadEncoding};

pub const enc_const: u8 = 0;
pub const enc_fixed: u8 = 1;
pub const enc_bits: u8 = 2;
pub const enc_rle: u8 = 3;

/// Go's binary.Uvarint: at most 10 bytes, the 10th at most 1.
pub fn uvarint(b: []const u8, pos: *usize) Error!u64 {
    var x: u64 = 0;
    var s: u6 = 0;
    var i: usize = 0;
    while (i < 10) : (i += 1) {
        if (pos.* + i >= b.len) return error.BadEncoding;
        const c = b[pos.* + i];
        if (c < 0x80) {
            if (i == 9 and c > 1) return error.BadEncoding;
            pos.* += i + 1;
            return x | (@as(u64, c) << s);
        }
        x |= @as(u64, c & 0x7f) << s;
        s +%= 7;
    }
    return error.BadEncoding;
}

pub fn varint(b: []const u8, pos: *usize) Error!i64 {
    const ux = try uvarint(b, pos);
    const x: i64 = @bitCast(ux >> 1);
    return if (ux & 1 != 0) ~x else x;
}

pub fn packedLen(n: usize, w: usize) usize {
    return (n * w + 7) / 8;
}

inline fn load64(p: []const u8, off: usize) u64 {
    if (off + 8 <= p.len) return std.mem.readInt(u64, p[off..][0..8], .little);
    var v: u64 = 0;
    var k: usize = 0;
    while (off + k < p.len and k < 8) : (k += 1) v |= @as(u64, p[off + k]) << @intCast(8 * k);
    return v;
}

/// Scalar unpack for a comptime width: groups of 8 values are w bytes, so every offset and shift in
/// the group is a constant and the loop body is straight-line code.
fn unpackScalarW(comptime w: u32, out: []u32, p: []const u8, base: u32, start: usize) void {
    const mask: u64 = (@as(u64, 1) << @as(u6, w)) - 1;
    var i = start;
    const n = out.len;
    // i is a multiple of 8 here (start is 0 or a SIMD prefix of whole groups).
    while (i + 8 <= n) : (i += 8) {
        const byte0 = i / 8 * w;
        if (byte0 + (7 * w) / 8 + 8 > p.len) break;
        inline for (0..8) |k| {
            const bit = k * w;
            const v = std.mem.readInt(u64, p[byte0 + bit / 8 ..][0..8], .little) >> (bit % 8);
            out[i + k] = @as(u32, @truncate(v & mask)) +% base;
        }
    }
    while (i < n) : (i += 1) {
        const bit = i * w;
        const v = load64(p, bit >> 3) >> @intCast(bit & 7);
        out[i] = @as(u32, @truncate(v & mask)) +% base;
    }
}

pub const UnpackMode = enum { generic, comptime_scalar, vector };
pub var unpack_mode: UnpackMode = .vector;

/// Generic (runtime width) loop, as Go's unpack32Go: the baseline for measuring comptime specialization.
fn unpackGeneric(out: []u32, p: []const u8, w: u32, base: u32) void {
    const mask: u64 = (@as(u64, 1) << @intCast(w)) - 1;
    var bit: usize = 0;
    for (out) |*o| {
        const v = load64(p, bit >> 3) >> @intCast(bit & 7);
        o.* = @as(u32, @truncate(v & mask)) +% base;
        bit += w;
    }
}

pub fn unpack32(out: []u32, p: []const u8, w: u32, base: u32) void {
    if (w == 0) {
        @memset(out, base);
        return;
    }
    switch (unpack_mode) {
        .generic => return unpackGeneric(out, p, w, base),
        .comptime_scalar => {},
        .vector => {
            const done = dispatch.unpackVector(out, p, w, base);
            if (done == out.len) return;
            return unpackRest(out, p, w, base, done);
        },
    }
    unpackRest(out, p, w, base, 0);
}

fn unpackRest(out: []u32, p: []const u8, w: u32, base: u32, start: usize) void {
    switch (w) {
        inline 1...32 => |cw| unpackScalarW(cw, out, p, base, start),
        else => unreachable,
    }
}

/// Decodes an encoded u32 column into out (len = rows of the column).
pub fn decodeU32s(src: []const u8, out: []u32) Error!void {
    if (src.len < 1) return error.BadEncoding;
    var pos: usize = 1;
    switch (src[0]) {
        enc_const => {
            const v = try uvarint(src, &pos);
            if (v > std.math.maxInt(u32) or pos != src.len) return error.BadEncoding;
            @memset(out, @intCast(v));
        },
        enc_fixed => {
            if (src.len < 2) return error.BadEncoding;
            const w = src[1];
            const p = src[2..];
            if ((w != 2 and w != 4) or p.len != w * out.len) return error.BadEncoding;
            if (w == 2) {
                for (out, 0..) |*o, i| o.* = std.mem.readInt(u16, p[2 * i ..][0..2], .little);
            } else {
                for (out, 0..) |*o, i| o.* = std.mem.readInt(u32, p[4 * i ..][0..4], .little);
            }
        },
        enc_bits => {
            const base = try uvarint(src, &pos);
            if (base > std.math.maxInt(u32) or pos >= src.len) return error.BadEncoding;
            const w = src[pos];
            const p = src[pos + 1 ..];
            if (w > 32 or p.len != packedLen(out.len, w)) return error.BadEncoding;
            unpack32(out, p, w, @intCast(base));
        },
        enc_rle => try decodeRLE(src[1..], out),
        else => return error.BadEncoding,
    }
}

/// decodeU32s at the listed (ascending) rows only, for bit-packed columns; others are decoded in
/// full. Returns the largest value among those rows.
pub fn decodeU32sAt(src: []const u8, out: []u32, rows: []const u32) Error!u32 {
    if (src.len > 0 and src[0] == enc_bits) {
        var pos: usize = 1;
        const base = try uvarint(src, &pos);
        if (base > std.math.maxInt(u32) or pos >= src.len) return error.BadEncoding;
        const w = src[pos];
        const p = src[pos + 1 ..];
        if (w > 32 or p.len != packedLen(out.len, w)) return error.BadEncoding;
        const mask: u64 = (@as(u64, 1) << @intCast(w)) - 1;
        var m: u32 = 0;
        for (rows) |r| {
            const bit = @as(usize, r) * w;
            const x = @as(u32, @truncate((load64(p, bit >> 3) >> @intCast(bit & 7)) & mask)) +% @as(u32, @intCast(base));
            out[r] = x;
            m = @max(m, x);
        }
        return m;
    }
    try decodeU32s(src, out);
    var m: u32 = 0;
    for (rows) |r| m = @max(m, out[r]);
    return m;
}

const BitReader = struct {
    b: []const u8,
    pos: usize = 0,
    fn read(r: *BitReader, w: u32) u32 {
        const v = load64(r.b, r.pos >> 3) >> @intCast(r.pos & 7);
        r.pos += w;
        if (w == 0) return 0;
        return @truncate(v & ((@as(u64, 1) << @intCast(w)) - 1));
    }
};

fn decodeRLE(src0: []const u8, out: []u32) Error!void {
    var pos: usize = 0;
    const runs = try uvarint(src0, &pos);
    if (runs > out.len) return error.BadEncoding;
    const base = try uvarint(src0, &pos);
    if (base > std.math.maxInt(u32) or src0.len < pos + 2) return error.BadEncoding;
    const w = src0[pos];
    const wr = src0[pos + 1];
    const src = src0[pos + 2 ..];
    if (w > 32 or wr > 32) return error.BadEncoding;
    const nv = packedLen(runs, w);
    const nl = packedLen(runs, wr);
    if (src.len != nv + nl) return error.BadEncoding;
    var vp: BitReader = .{ .b = src[0..nv] };
    var lp: BitReader = .{ .b = src[nv..] };
    var o: usize = 0;
    var r: usize = 0;
    while (r < runs) : (r += 1) {
        const v = vp.read(w) +% @as(u32, @intCast(base));
        const l = lp.read(wr);
        if (l == 0 or l > out.len - o) return error.BadEncoding;
        @memset(out[o .. o + l], v);
        o += l;
    }
    if (o != out.len) return error.BadEncoding;
}

/// Decodes a u64 column (time offsets): constant or bit-packed up to 56 bits.
pub fn decodeU64s(src: []const u8, out: []u64) Error!void {
    if (src.len < 1) return error.BadEncoding;
    var pos: usize = 1;
    switch (src[0]) {
        enc_const => {
            const v = try uvarint(src, &pos);
            if (pos != src.len) return error.BadEncoding;
            @memset(out, v);
        },
        enc_bits => {
            const base = try uvarint(src, &pos);
            if (pos >= src.len) return error.BadEncoding;
            const w = src[pos];
            const p = src[pos + 1 ..];
            if (w > 56 or p.len != packedLen(out.len, w)) return error.BadEncoding;
            if (w == 0) {
                @memset(out, base);
                return;
            }
            switch (w) {
                inline 1...56 => |cw| unpack64W(cw, out, p, base),
                else => unreachable,
            }
        },
        else => return error.BadEncoding,
    }
}

fn unpack64W(comptime w: u32, out: []u64, p: []const u8, base: u64) void {
    const mask: u64 = (@as(u64, 1) << @as(u6, w)) - 1;
    var bit: usize = 0;
    for (out) |*o| {
        o.* = ((load64(p, bit >> 3) >> @intCast(bit & 7)) & mask) +% base;
        bit += w;
    }
}

// ---- tests: round trips against a reference packer ----

fn pack(alloc: std.mem.Allocator, vals: []const u32, base: u32, w: u32) ![]u8 {
    var out: std.ArrayList(u8) = .empty;
    var acc: u64 = 0;
    var nb: u32 = 0;
    for (vals) |v| {
        acc |= @as(u64, v - base) << @intCast(nb);
        nb += w;
        while (nb >= 8) {
            try out.append(alloc, @truncate(acc));
            acc >>= 8;
            nb -= 8;
        }
    }
    if (nb > 0) try out.append(alloc, @truncate(acc));
    return out.toOwnedSlice(alloc);
}

test "unpack all widths and modes" {
    const a = std.testing.allocator;
    var prng = std.Random.DefaultPrng.init(42);
    const rnd = prng.random();
    for (1..33) |w| {
        for ([_]usize{ 0, 1, 7, 8, 9, 63, 64, 65, 1000 }) |n| {
            const vals = try a.alloc(u32, n);
            defer a.free(vals);
            const maxv: u64 = (@as(u64, 1) << @intCast(w)) - 1;
            for (vals) |*v| v.* = 5 +% @as(u32, @truncate(rnd.int(u64) & maxv));
            if (w == 32) for (vals) |*v| {
                v.* -%= 5;
            };
            const base: u32 = if (w == 32) 0 else 5;
            const p = try pack(a, vals, base, @intCast(w));
            defer a.free(p);
            const got = try a.alloc(u32, n);
            defer a.free(got);
            for ([_]UnpackMode{ .generic, .comptime_scalar, .vector }) |m| {
                unpack_mode = m;
                @memset(got, 0xdead);
                unpack32(got, p, @intCast(w), base);
                try std.testing.expectEqualSlices(u32, vals, got);
            }
            unpack_mode = .vector;
        }
    }
}

test "uvarint" {
    var pos: usize = 0;
    try std.testing.expectEqual(@as(u64, 300), try uvarint(&.{ 0xac, 0x02 }, &pos));
    pos = 0;
    try std.testing.expectError(error.BadEncoding, uvarint(&.{0x80}, &pos));
    pos = 0;
    try std.testing.expectEqual(@as(i64, -3), try varint(&.{5}, &pos));
}
