//! Root of the object compiled for x86-64-v3 (AVX2, BMI2, SSE4.2 crc32). Only these entry points
//! are built with the newer CPU features; dispatch.zig calls them after checking CPUID.
const std = @import("std");
const simd = @import("simd.zig");

export fn kz_unpack_v3(out: [*]u32, n: usize, p: [*]const u8, plen: usize, w: u32, base: u32) usize {
    return simd.unpackVec(out[0..n], p[0..plen], w, base);
}

/// std's CRC-32C picks the SSE4.2 instruction at comptime from the target; in this object it does.
export fn kz_crc32c_v3(p: [*]const u8, n: usize) u32 {
    return std.hash.crc.@"CRC-32/ISCSI".hash(p[0..n]);
}
