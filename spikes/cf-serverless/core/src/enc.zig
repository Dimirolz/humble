//! Varints and bit-packing (the integer encodings of part format v3, see go-columnar-v3/store/enc.go and
//! kernels-zig/src/enc.zig). Every decoder is total: arbitrary bytes give an error or values, never UB.
const std = @import("std");
const Allocator = std.mem.Allocator;

pub const Error = error{BadEncoding};
pub const Buf = std.ArrayList(u8);

pub fn putUvarint(b: *Buf, a: Allocator, v0: u64) !void {
    var v = v0;
    while (v >= 0x80) : (v >>= 7) try b.append(a, @as(u8, @truncate(v)) | 0x80);
    try b.append(a, @truncate(v));
}

pub fn putVarint(b: *Buf, a: Allocator, v: i64) !void {
    const ux: u64 = @bitCast(v << 1);
    try putUvarint(b, a, if (v < 0) ~ux else ux);
}

pub fn putStr(b: *Buf, a: Allocator, s: []const u8) !void {
    try putUvarint(b, a, s.len);
    try b.appendSlice(a, s);
}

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

pub fn uvarint32(b: []const u8, pos: *usize) Error!u32 {
    const v = try uvarint(b, pos);
    if (v > std.math.maxInt(u32)) return error.BadEncoding;
    return @intCast(v);
}

pub fn str(b: []const u8, pos: *usize) Error![]const u8 {
    const n = try uvarint(b, pos);
    if (n > b.len - pos.*) return error.BadEncoding;
    const s = b[pos.* .. pos.* + @as(usize, @intCast(n))];
    pos.* += @intCast(n);
    return s;
}

/// Bits needed for codes 0..n-1 (0 when n <= 1).
pub fn widthFor(n: usize) u8 {
    if (n <= 1) return 0;
    return @intCast(64 - @clz(@as(u64, n - 1)));
}

pub fn packedLen(n: usize, w: usize) usize {
    return (n * w + 7) / 8;
}

/// Appends vals packed little-endian, w bits each (w <= 32).
pub fn pack(b: *Buf, a: Allocator, vals: []const u32, w: u8) !void {
    if (w == 0) return;
    var acc: u64 = 0;
    var nb: u7 = 0;
    for (vals) |v| {
        acc |= @as(u64, v) << @intCast(nb);
        nb += @intCast(w);
        while (nb >= 8) {
            try b.append(a, @truncate(acc));
            acc >>= 8;
            nb -= 8;
        }
    }
    if (nb > 0) try b.append(a, @truncate(acc));
}

inline fn load64(p: []const u8, off: usize) u64 {
    if (off + 8 <= p.len) return std.mem.readInt(u64, p[off..][0..8], .little);
    var v: u64 = 0;
    var k: usize = 0;
    while (off + k < p.len and k < 8) : (k += 1) v |= @as(u64, p[off + k]) << @intCast(8 * k);
    return v;
}

fn unpackW(comptime w: u32, out: []u32, p: []const u8) void {
    const mask: u64 = (@as(u64, 1) << @as(u6, w)) - 1;
    var i: usize = 0;
    const n = out.len;
    while (i + 8 <= n) : (i += 8) {
        const byte0 = i / 8 * w;
        if (byte0 + (7 * w) / 8 + 8 > p.len) break;
        inline for (0..8) |k| {
            const bit = k * w;
            const v = std.mem.readInt(u64, p[byte0 + bit / 8 ..][0..8], .little) >> (bit % 8);
            out[i + k] = @truncate(v & mask);
        }
    }
    while (i < n) : (i += 1) {
        const bit = i * w;
        const v = load64(p, bit >> 3) >> @intCast(bit & 7);
        out[i] = @truncate(v & mask);
    }
}

/// Unpacks out.len values of width w; comptime-specialized per width (kernels-zig: 30.0 -> 23.7 ms).
pub fn unpack(out: []u32, p: []const u8, w: u8) Error!void {
    if (w > 32) return error.BadEncoding;
    if (p.len != packedLen(out.len, w)) return error.BadEncoding;
    if (w == 0) {
        @memset(out, 0);
        return;
    }
    switch (w) {
        inline 1...32 => |cw| unpackW(cw, out, p),
        else => unreachable,
    }
}

test "pack roundtrip" {
    const a = std.testing.allocator;
    var vals: [1000]u32 = undefined;
    for (&vals, 0..) |*v, i| v.* = @intCast((i * 7919) % 1500);
    for ([_]u8{ 1, 5, 11, 17, 32 }) |w| {
        var b: Buf = .empty;
        defer b.deinit(a);
        const m: u64 = (@as(u64, 1) << @intCast(w)) - 1;
        var masked: [1000]u32 = undefined;
        for (vals, 0..) |v, i| masked[i] = @intCast(v & m);
        try pack(&b, a, &masked, w);
        var out: [1000]u32 = undefined;
        try unpack(&out, b.items, w);
        try std.testing.expectEqualSlices(u32, &masked, &out);
    }
}
