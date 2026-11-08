//! Run-time CPU dispatch. The binary is built for baseline x86-64 (no CPU floor); the hot kernels
//! also exist in an x86-64-v3 object (see simd_v3.zig and build.zig), used when CPUID and XGETBV say
//! AVX2 and SSE4.2 are usable. KZ_CPU=base forces the baseline paths (for measurement).
const std = @import("std");
const builtin = @import("builtin");
const opts = @import("build_options");
const simd = @import("simd.zig");

extern fn kz_unpack_v3(out: [*]u32, n: usize, p: [*]const u8, plen: usize, w: u32, base: u32) usize;
extern fn kz_crc32c_v3(p: [*]const u8, n: usize) u32;

pub const Level = enum { base, v3 };
pub var level: Level = .base;
/// false: skip the vector unpack on the baseline path (SSE2 has no per-lane variable shift).
pub var base_vector: bool = false;
/// false: software CRC-32C even when SSE4.2 is there (KZ_CRC=base)
pub var crc_hw: bool = true;

fn cpuid(leaf: u32, sub: u32) [4]u32 {
    var a: u32 = undefined;
    var b: u32 = undefined;
    var c: u32 = undefined;
    var d: u32 = undefined;
    asm volatile ("cpuid"
        : [a] "={eax}" (a),
          [b] "={ebx}" (b),
          [c] "={ecx}" (c),
          [d] "={edx}" (d),
        : [leaf] "{eax}" (leaf),
          [sub] "{ecx}" (sub),
    );
    return .{ a, b, c, d };
}

fn xgetbv() u64 {
    var lo: u32 = undefined;
    var hi: u32 = undefined;
    asm volatile ("xgetbv"
        : [lo] "={eax}" (lo),
          [hi] "={edx}" (hi),
        : [c] "{ecx}" (@as(u32, 0)),
    );
    return @as(u64, hi) << 32 | lo;
}

pub fn detect() Level {
    if (!opts.v3_object) return .base;
    const l1 = cpuid(1, 0);
    const sse42 = l1[2] & (1 << 20) != 0;
    const osxsave = l1[2] & (1 << 27) != 0;
    const avx = l1[2] & (1 << 28) != 0;
    if (!sse42 or !osxsave or !avx) return .base;
    if (xgetbv() & 0x6 != 0x6) return .base; // OS saves XMM and YMM state
    if (cpuid(0, 0)[0] < 7) return .base;
    const l7 = cpuid(7, 0);
    const avx2 = l7[1] & (1 << 5) != 0;
    const bmi2 = l7[1] & (1 << 8) != 0;
    return if (avx2 and bmi2) .v3 else .base;
}

pub fn init(env_cpu: ?[]const u8, env_basevec: ?[]const u8, env_crc: ?[]const u8) void {
    level = detect();
    if (env_crc) |v| crc_hw = !std.mem.eql(u8, v, "base");
    if (env_cpu) |v| {
        if (std.mem.eql(u8, v, "base")) level = .base;
    }
    if (env_basevec) |v| base_vector = std.mem.eql(u8, v, "1");
}

pub fn unpackVector(out: []u32, p: []const u8, w: u32, base: u32) usize {
    if (opts.v3_object and level == .v3) return kz_unpack_v3(out.ptr, out.len, p.ptr, p.len, w, base);
    if (base_vector) return simd.unpackVec(out, p, w, base);
    return 0;
}

pub fn crc32c(p: []const u8) u32 {
    if (opts.v3_object and level == .v3 and crc_hw) return kz_crc32c_v3(p.ptr, p.len);
    return std.hash.crc.@"CRC-32/ISCSI".hash(p);
}
