const std = @import("std");

// `zig build` -> zig-out/bin/kz: static x86_64-linux-musl, baseline x86-64 CPU (no floor), with an
// x86-64-v3 object for the dispatched kernels. Options:
//   -Dv3=false     no v3 object (pure baseline binary)
//   -Dcpu=...      CPU of the main binary (e.g. x86_64_v3 to measure a whole-program AVX2 build)
pub fn build(b: *std.Build) void {
    const std_opt = b.standardOptimizeOption(.{ .preferred_optimize_mode = .fast });
    // -Dsafety: the release build with Zig's runtime safety checks kept (ReleaseSafe), to measure them
    const safety = b.option(bool, "safety", "keep runtime safety checks in the release build") orelse false;
    const optimize: std.builtin.OptimizeMode = if (safety and std_opt == .fast) .safe else std_opt;
    const v3 = b.option(bool, "v3", "link the x86-64-v3 kernel object and dispatch to it") orelse true;
    const cpu = b.option([]const u8, "cpu", "CPU model of the main binary") orelse "baseline";
    const native = b.option(bool, "native", "build for the host (glibc-free native target)") orelse false;

    var q: std.Target.Query = .{ .cpu_arch = .x86_64, .os_tag = .linux, .abi = .musl };
    if (!std.mem.eql(u8, cpu, "baseline")) {
        const m: *const std.Target.Cpu.Model = if (std.mem.eql(u8, cpu, "x86_64_v2"))
            &std.Target.x86.cpu.x86_64_v2
        else if (std.mem.eql(u8, cpu, "x86_64_v3"))
            &std.Target.x86.cpu.x86_64_v3
        else
            @panic("cpu: baseline, x86_64_v2 or x86_64_v3");
        q.cpu_model = .{ .explicit = m };
    } else q.cpu_model = .baseline;
    const target = if (native) b.standardTargetOptions(.{}) else b.resolveTargetQuery(q);

    const options = b.addOptions();
    options.addOption(bool, "v3_object", v3);

    const mod = b.createModule(.{
        .root_source_file = b.path("src/main.zig"),
        .target = target,
        .optimize = optimize,
        .strip = optimize != .debug,
    });
    mod.addOptions("build_options", options);

    if (v3) {
        var q3 = q;
        q3.cpu_model = .{ .explicit = &std.Target.x86.cpu.x86_64_v3 };
        const obj = b.addObject(.{
            .name = "kz_v3",
            .root_module = b.createModule(.{
                .root_source_file = b.path("src/simd_v3.zig"),
                .target = b.resolveTargetQuery(q3),
                .optimize = optimize,
                .strip = optimize != .debug,
            }),
        });
        mod.addObject(obj);
    }

    const exe = b.addExecutable(.{ .name = "kz", .root_module = mod, .linkage = .static });
    b.installArtifact(exe);

    const tests = b.addTest(.{ .root_module = mod });
    const run_tests = b.addRunArtifact(tests);
    b.step("test", "unit tests").dependOn(&run_tests.step);
}
