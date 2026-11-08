//! Native build of the core: the same api.call over stdin/stdout frames, for tests and to measure
//! the wazero overhead against native code. Frame in: u32 op | u32 len | request; out: u32 status |
//! u32 len | response. `hbcore selftest` runs nothing but a version call.
const std = @import("std");
const Io = std.Io;
const api = @import("api.zig");

pub fn main(init: std.process.Init) !void {
    const gpa = init.gpa;
    const io = init.io;
    var inbuf: [1 << 16]u8 = undefined;
    var outbuf: [1 << 16]u8 = undefined;
    var in = Io.File.stdin().readerStreaming(io, &inbuf);
    var outw = Io.File.stdout().writerStreaming(io, &outbuf);
    const w = &outw.interface;
    var arena: std.heap.ArenaAllocator = .init(gpa);
    defer arena.deinit();
    while (true) {
        defer _ = arena.reset(.retain_capacity);
        const a = arena.allocator();
        var hdr: [8]u8 = undefined;
        in.interface.readSliceAll(&hdr) catch |err| switch (err) {
            error.EndOfStream => break,
            else => return err,
        };
        const op = std.mem.readInt(u32, hdr[0..4], .little);
        const len = std.mem.readInt(u32, hdr[4..8], .little);
        const req = try a.alloc(u8, len);
        try in.interface.readSliceAll(req);
        const r = api.call(a, op, req);
        var oh: [8]u8 = undefined;
        std.mem.writeInt(u32, oh[0..4], if (r.ok) 0 else 1, .little);
        std.mem.writeInt(u32, oh[4..8], @intCast(r.out.len), .little);
        try w.writeAll(&oh);
        try w.writeAll(r.out);
        try w.flush();
    }
}

test {
    _ = @import("enc.zig");
    _ = @import("event.zig");
    _ = @import("ingest.zig");
    _ = @import("day.zig");
    _ = @import("rollup.zig");
    _ = @import("query.zig");
}
