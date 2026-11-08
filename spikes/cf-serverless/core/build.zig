const std = @import("std");

// zig build            -> zig-out/bin/hbcore.wasm (wasm32-freestanding, ReleaseSmall) and
//                         zig-out/bin/hbcore (native static musl, ReleaseFast)
// zig build test       -> unit tests (native, Debug)
pub fn build(b: *std.Build) void {
    const wasm_opt = b.option(std.builtin.OptimizeMode, "wasm-opt", "Wasm optimize mode") orelse .small;
    const wasm_target = b.resolveTargetQuery(.{ .cpu_arch = .wasm32, .os_tag = .freestanding, .cpu_features_add = std.Target.wasm.featureSet(&.{ .bulk_memory, .simd128 }) });
    const wasm = b.addExecutable(.{ .name = "hbcore", .root_module = b.createModule(.{
        .root_source_file = b.path("src/wasm.zig"),
        .target = wasm_target,
        .optimize = wasm_opt,
        .strip = true,
    }) });
    wasm.entry = .disabled;
    wasm.rdynamic = true;
    b.installArtifact(wasm);

    const native_target = b.resolveTargetQuery(.{ .cpu_arch = .x86_64, .os_tag = .linux, .abi = .musl });
    const nopt = b.option(std.builtin.OptimizeMode, "native-opt", "native optimize mode") orelse .fast;
    const exe = b.addExecutable(.{ .name = "hbcore", .root_module = b.createModule(.{
        .root_source_file = b.path("src/main.zig"),
        .target = native_target,
        .optimize = nopt,
        .strip = nopt != .debug,
    }), .linkage = .static });
    b.installArtifact(exe);

    const tests = b.addTest(.{ .root_module = b.createModule(.{ .root_source_file = b.path("src/main.zig"), .target = b.graph.host, .optimize = .debug }) });
    b.step("test", "unit tests").dependOn(&b.addRunArtifact(tests).step);
}
