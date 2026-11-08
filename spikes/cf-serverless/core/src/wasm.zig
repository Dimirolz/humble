//! Wasm exports (wasm32-freestanding: no WASI, no imports; runs unchanged in Workers, browsers and
//! wazero). The host: p = hb_alloc(n); write request at p; status = hb_call(op, p, n);
//! read hb_out_len() bytes at hb_out_ptr(); hb_reset() frees everything of the call.
const std = @import("std");
const api = @import("api.zig");

var arena: std.heap.ArenaAllocator = .init(std.heap.wasm_allocator);
var out: []const u8 = &.{};

export fn hb_alloc(n: u32) u32 {
    api.backing = std.heap.wasm_allocator;
    const b = arena.allocator().alloc(u8, n) catch return 0;
    return @intCast(@intFromPtr(b.ptr));
}

export fn hb_call(op: u32, ptr: u32, len: u32) u32 {
    const req = @as([*]const u8, @ptrFromInt(ptr))[0..len];
    const r = api.call(arena.allocator(), op, req);
    out = r.out;
    return if (r.ok) 0 else 1;
}

export fn hb_out_ptr() u32 {
    return @intCast(@intFromPtr(out.ptr));
}

export fn hb_out_len() u32 {
    return @intCast(out.len);
}

export fn hb_reset() void {
    out = &.{};
    _ = arena.reset(.retain_capacity);
}
