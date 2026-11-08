//! `@Vector` bit-unpacking. One group of 8 values of width w is exactly w bytes, so for a comptime w
//! the byte offset and shift of every lane are constants: a group is one 32-byte load, one byte
//! @shuffle that gives each lane the 4 bytes holding its value, one per-lane shift, a mask and an add.
//! This file is compiled twice: into the baseline binary (SSE2 only) and into an x86-64-v3 object
//! (AVX2: vpshufb/vpermq + vpsrlvd), chosen at run time by dispatch.zig.
const std = @import("std");

fn groupMask(comptime w: u32) @Vector(32, i32) {
    var m: [32]i32 = undefined;
    for (0..8) |k| {
        const off = k * w / 8;
        for (0..4) |j| m[4 * k + j] = @intCast(off + j);
    }
    return m;
}

fn groupShift(comptime w: u32) @Vector(8, u32) {
    var s: [8]u32 = undefined;
    for (0..8) |k| s[k] = @intCast(k * w % 8);
    return s;
}

fn unpackVecW(comptime w: u32, out: []u32, p: []const u8, base: u32) usize {
    const V = @Vector(8, u32);
    const mask: V = @splat(@as(u32, @truncate((@as(u64, 1) << w) - 1)));
    const shifts = comptime groupShift(w);
    const sm = comptime groupMask(w);
    const vbase: V = @splat(base);
    var i: usize = 0;
    var byte0: usize = 0;
    // Two groups per iteration: more independent work per loop trip.
    while (i + 16 <= out.len and byte0 + w + 32 <= p.len) : ({
        i += 16;
        byte0 += 2 * w;
    }) {
        inline for (0..2) |g| {
            const bytes: @Vector(32, u8) = p[byte0 + g * w ..][0..32].*;
            const lanes: @Vector(32, u8) = @shuffle(u8, bytes, undefined, sm);
            const v: V = @bitCast(lanes);
            out[i + 8 * g ..][0..8].* = ((v >> shifts) & mask) +% vbase;
        }
    }
    return i;
}

/// Decodes a prefix of out (a multiple of 8 values) and returns its length; widths above 24 are left
/// to the scalar kernel (a lane would need more than 4 bytes).
pub fn unpackVec(out: []u32, p: []const u8, w: u32, base: u32) usize {
    return switch (w) {
        inline 1...24 => |cw| unpackVecW(cw, out, p, base),
        else => 0,
    };
}
