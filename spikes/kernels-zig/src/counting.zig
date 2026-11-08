//! A forwarding allocator that counts calls into the backing allocator (KZ_COUNTALLOC=1), to show
//! where a query allocates: arenas and slabs make the per-block loop allocation-free.
const std = @import("std");
const Alignment = std.mem.Alignment;

pub const Counting = struct {
    backing: std.mem.Allocator,
    allocs: std.atomic.Value(u64) = .init(0),
    bytes: std.atomic.Value(u64) = .init(0),

    pub fn allocator(c: *Counting) std.mem.Allocator {
        return .{ .ptr = c, .vtable = &.{ .alloc = alloc, .resize = resize, .remap = remap, .free = free } };
    }
    fn alloc(p: *anyopaque, len: usize, a: Alignment, ra: usize) ?[*]u8 {
        const c: *Counting = @ptrCast(@alignCast(p));
        _ = c.allocs.fetchAdd(1, .monotonic);
        _ = c.bytes.fetchAdd(len, .monotonic);
        return c.backing.rawAlloc(len, a, ra);
    }
    fn resize(p: *anyopaque, m: []u8, a: Alignment, n: usize, ra: usize) bool {
        const c: *Counting = @ptrCast(@alignCast(p));
        return c.backing.rawResize(m, a, n, ra);
    }
    fn remap(p: *anyopaque, m: []u8, a: Alignment, n: usize, ra: usize) ?[*]u8 {
        const c: *Counting = @ptrCast(@alignCast(p));
        _ = c.allocs.fetchAdd(1, .monotonic);
        return c.backing.rawRemap(m, a, n, ra);
    }
    fn free(p: *anyopaque, m: []u8, a: Alignment, ra: usize) void {
        const c: *Counting = @ptrCast(@alignCast(p));
        c.backing.rawFree(m, a, ra);
    }
};
