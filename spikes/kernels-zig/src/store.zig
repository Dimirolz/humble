//! Read-only access to a v3 store directory: MANIFEST, part headers and section directory, CRC-checked
//! section reads with optional zstd, dictionaries and the per-site dense visitor numbering.
//! Format: Go store/part.go, part3.go, index.go.
const std = @import("std");
const Io = std.Io;
const enc = @import("enc.zig");
const dispatch = @import("dispatch.zig");
const tz = @import("tz.zig");

pub const num_dims = 18;
pub const dim_path = 0;
pub const dim_country = 4;
pub const day_us: i64 = 86_400_000_000;

// Per-block columns.
pub const c_ts = 0;
pub const c_typ = 1;
pub const c_frows = 2;
pub const c_fuser = 3;
pub const c_ffirst = 4;
pub const c_fdur = 5;
pub const c_dim0 = 10;
pub const num_block_cols = c_dim0 + num_dims;
// Part-level sections: dictionaries, stable dictionary, edges, 11 rollups x 2.
const ps_dict0 = 0;
const num_rolls = 14; // 11 dimensions + whole day + entry + exit (Go: rollup.go numRolls)
const num_part_secs = num_dims + 2 + 2 * num_rolls;
const user_chunk = 4096;
const prefix_size = 20;
const max_header = 16 << 20;

pub const Error = error{ PartCorrupt, BadManifest, Unsupported } || enc.Error;

pub const Sec = struct { off: u64, clen: u32, raw_len: u32, crc: u32, zstd: bool };
pub const BlockInfo = struct { rows: u32, frags: u32 };

pub const Dict = struct {
    blob: []const u8,
    off: []const u32, // n+1

    pub fn n(d: *const Dict) usize {
        return d.off.len - 1;
    }
    pub fn get(d: *const Dict, i: usize) []const u8 {
        return d.blob[d.off[i]..d.off[i + 1]];
    }
    /// The code of s, or null: dictionaries are sorted (checked on load).
    pub fn find(d: *const Dict, s: []const u8) ?u32 {
        var lo: usize = 0;
        var hi: usize = d.n();
        while (lo < hi) {
            const m = (lo + hi) / 2;
            switch (std.mem.order(u8, d.get(m), s)) {
                .lt => lo = m + 1,
                .gt => hi = m,
                .eq => return @intCast(m),
            }
        }
        return null;
    }
};

pub const Part = struct {
    path: []const u8,
    file: Io.File,
    day: i64,
    rows: u32,
    n_users: u32,
    n_chunks: u32,
    data_off: u64,
    blocks: []BlockInfo,
    secs: []Sec,
    dicts: [num_dims]?*Dict = @splat(null),
    /// dense visitor number of each user code, from the site's index
    dense: []u32 = &.{},

    pub fn blockSec(p: *const Part, b: usize, c: usize) usize {
        return num_part_secs + p.n_chunks + b * num_block_cols + c;
    }
    pub fn userSec(p: *const Part, i: usize) usize {
        _ = p;
        return num_part_secs + i;
    }
};

/// Reusable per-worker memory for section reads.
pub const SecBuf = struct {
    raw: []u8 = &.{},
    dec: []u8 = &.{},

    fn ensure(gpa: std.mem.Allocator, s: *[]u8, n: usize) ![]u8 {
        if (s.len < n) {
            if (s.len > 0) gpa.free(s.*);
            s.* = try gpa.alloc(u8, n + n / 4);
        }
        return s.*[0..n];
    }
};

pub var crc_checks: bool = true;

pub fn readSec(gpa: std.mem.Allocator, io: Io, p: *const Part, i: usize, buf: *SecBuf) ![]const u8 {
    const s = p.secs[i];
    const raw = try SecBuf.ensure(gpa, &buf.raw, s.clen);
    if (s.clen > 0) {
        const n = try p.file.readPositionalAll(io, raw, p.data_off + s.off);
        if (n != s.clen) return error.PartCorrupt;
    }
    if (crc_checks and dispatch.crc32c(raw) != s.crc) {
        std.log.err("{s}: section {d}: crc mismatch", .{ p.path, i });
        return error.PartCorrupt;
    }
    if (!s.zstd) return raw;
    // zstd: std's decoder, writing straight into a fixed buffer. Go writes single-segment frames, so
    // the window is the content size; the decoder needs room for one more block.
    const want = @as(usize, s.raw_len) + std.compress.zstd.block_size_max;
    const dec = try SecBuf.ensure(gpa, &buf.dec, want);
    var in: Io.Reader = .fixed(raw);
    var w: Io.Writer = .fixed(dec);
    var z: std.compress.zstd.Decompress = .init(&in, &.{}, .{ .window_len = @max(s.raw_len, 1 << 10) });
    const got = z.reader.streamRemaining(&w) catch return error.PartCorrupt;
    if (got != s.raw_len) return error.PartCorrupt;
    return dec[0..got];
}

fn parseHeader(p: *Part, gpa: std.mem.Allocator, h: []const u8, data_off: u64, file_size: u64) !void {
    var pos: usize = 0;
    const site_len = try enc.uvarint(h, &pos);
    if (site_len > h.len - pos) return error.PartCorrupt;
    pos += site_len;
    p.day = try enc.varint(h, &pos);
    const rows = try enc.uvarint(h, &pos);
    if (rows > 1 << 31) return error.PartCorrupt;
    p.rows = @intCast(rows);
    _ = try enc.varint(h, &pos); // min ts
    _ = try enc.varint(h, &pos); // max ts
    const nu = try enc.uvarint(h, &pos);
    const ns = try enc.uvarint(h, &pos);
    const nb = try enc.uvarint(h, &pos);
    if (nu > 1 << 31 or ns > 1 << 31 or nb > h.len) return error.PartCorrupt;
    p.n_users = @intCast(nu);
    p.n_chunks = @intCast((nu + user_chunk - 1) / user_chunk);
    p.blocks = try gpa.alloc(BlockInfo, nb);
    var rsum: u64 = 0;
    for (p.blocks) |*b| {
        const r = try enc.uvarint(h, &pos);
        const f = try enc.uvarint(h, &pos);
        if (r == 0 or f == 0 or f > r or r > rows) return error.PartCorrupt;
        b.* = .{ .rows = @intCast(r), .frags = @intCast(f) };
        rsum += r;
    }
    if (rsum != rows) return error.PartCorrupt;
    const nsec = try enc.uvarint(h, &pos);
    if (nsec != num_part_secs + p.n_chunks + nb * num_block_cols) return error.PartCorrupt;
    p.secs = try gpa.alloc(Sec, nsec);
    for (p.secs) |*s| {
        const off = try enc.uvarint(h, &pos);
        const cl = try enc.uvarint(h, &pos);
        const rl = try enc.uvarint(h, &pos);
        if (h.len - pos < 5 or cl > std.math.maxInt(u32) or rl > std.math.maxInt(u32)) return error.PartCorrupt;
        const crc = std.mem.readInt(u32, h[pos..][0..4], .little);
        const flags = h[pos + 4];
        pos += 5;
        if (flags > 1 or (flags == 0 and cl != rl)) return error.PartCorrupt;
        if (off > file_size or data_off + off + cl > file_size) return error.PartCorrupt;
        s.* = .{ .off = off, .clen = @intCast(cl), .raw_len = @intCast(rl), .crc = crc, .zstd = flags == 1 };
    }
    if (pos != h.len) return error.PartCorrupt;
}

pub fn openPart(gpa: std.mem.Allocator, io: Io, dir: Io.Dir, path: []const u8) !Part {
    const f = try dir.openFile(io, path, .{});
    errdefer f.close(io);
    const size = try f.length(io);
    var pre: [prefix_size]u8 = undefined;
    if (try f.readPositionalAll(io, &pre, 0) != prefix_size or !std.mem.eql(u8, pre[0..8], "HMBLPART"))
        return error.PartCorrupt;
    const version = std.mem.readInt(u32, pre[8..12], .little);
    const hl = std.mem.readInt(u32, pre[12..16], .little);
    if (version != 3) return error.Unsupported;
    if (hl > max_header or hl + prefix_size > size) return error.PartCorrupt;
    const h = try gpa.alloc(u8, hl);
    defer gpa.free(h);
    if (try f.readPositionalAll(io, h, prefix_size) != hl) return error.PartCorrupt;
    if (dispatch.crc32c(h) != std.mem.readInt(u32, pre[16..20], .little)) return error.PartCorrupt;
    var p: Part = .{ .path = path, .file = f, .day = 0, .rows = 0, .n_users = 0, .n_chunks = 0, .data_off = prefix_size + hl, .blocks = &.{}, .secs = &.{} };
    try parseHeader(&p, gpa, h, prefix_size + hl, size);
    return p;
}

fn decodeDict(gpa: std.mem.Allocator, b0: []const u8) !*Dict {
    var pos: usize = 0;
    const n = try enc.uvarint(b0, &pos);
    if (n == 0 or n > b0.len) return error.PartCorrupt;
    const off = try gpa.alloc(u32, n + 1);
    off[0] = 0;
    var total: u64 = 0;
    for (0..n) |i| {
        const l = try enc.uvarint(b0, &pos);
        total += l;
        if (total > b0.len) return error.PartCorrupt;
        off[i + 1] = @intCast(total);
    }
    if (total != b0.len - pos) return error.PartCorrupt;
    const d = try gpa.create(Dict);
    d.* = .{ .blob = try gpa.dupe(u8, b0[pos..]), .off = off };
    if (off[1] != 0) return error.PartCorrupt;
    for (1..n) |i| if (std.mem.order(u8, d.get(i - 1), d.get(i)) != .lt) return error.PartCorrupt;
    return d;
}

pub const Site = struct {
    name: []const u8,
    parts: std.ArrayList(Part) = .empty, // sorted by day
    zones: std.StringHashMapUnmanaged(tz.Zone) = .empty,
    n_dense: u32 = 0,
    indexed: bool = false,
};

/// An open store directory. Long-lived metadata (headers, dictionaries, zones, the visitor index) is
/// allocated from `meta`, an arena that lives as long as the store and is only used on the calling
/// thread; `gpa` (thread-safe) backs the arena and the workers' read buffers.
pub const Store = struct {
    gpa: std.mem.Allocator,
    meta: std.heap.ArenaAllocator,
    io: Io,
    dir: Io.Dir,
    sites: std.StringArrayHashMapUnmanaged(Site) = .empty,
    sbuf: SecBuf = .{},

    const ManifestPart = struct { site: []const u8, day: i64, file: []const u8, rows: u64 };
    const Manifest = struct {
        version: i64,
        partVersion: u32,
        watermark: u64,
        gen: u64,
        parts: []ManifestPart,
        tombstones: ?[]std.json.Value = null,
    };

    pub fn open(gpa: std.mem.Allocator, io: Io, path: []const u8) !*Store {
        const s = try gpa.create(Store);
        s.* = .{ .gpa = gpa, .meta = .init(gpa), .io = io, .dir = try Io.Dir.cwd().openDir(io, path, .{}) };
        const ma = s.meta.allocator();
        const raw = try s.dir.readFileAlloc(io, "MANIFEST", gpa, .limited(64 << 20));
        defer gpa.free(raw);
        if (raw.len < 4) return error.BadManifest;
        const body = raw[0 .. raw.len - 4];
        if (dispatch.crc32c(body) != std.mem.readInt(u32, raw[raw.len - 4 ..][0..4], .little)) return error.BadManifest;
        const m = try std.json.parseFromSlice(Manifest, gpa, body, .{ .ignore_unknown_fields = true });
        defer m.deinit();
        if (m.value.version != 1) return error.BadManifest;
        // Tombstones would hide events still in parts; the kernel does not apply them.
        if (m.value.tombstones) |t| if (t.len > 0) return error.Unsupported;
        for (m.value.parts) |mp| {
            const gop = try s.sites.getOrPut(ma, mp.site);
            if (!gop.found_existing) {
                gop.key_ptr.* = try ma.dupe(u8, mp.site);
                gop.value_ptr.* = .{ .name = gop.key_ptr.* };
            }
            const rel = try std.fmt.allocPrint(ma, "parts/{s}", .{mp.file});
            var p = try openPart(ma, io, s.dir, rel);
            if (p.day != mp.day or p.rows != mp.rows) return error.BadManifest;
            p.path = rel;
            try gop.value_ptr.parts.append(ma, p);
        }
        for (s.sites.values()) |*st| {
            std.mem.sort(Part, st.parts.items, {}, struct {
                fn lt(_: void, a: Part, b: Part) bool {
                    return a.day < b.day;
                }
            }.lt);
        }
        return s;
    }

    pub fn deinit(s: *Store) void {
        for (s.sites.values()) |*st| for (st.parts.items) |*p| p.file.close(s.io);
        s.dir.close(s.io);
        if (s.sbuf.raw.len > 0) s.gpa.free(s.sbuf.raw);
        if (s.sbuf.dec.len > 0) s.gpa.free(s.sbuf.dec);
        s.meta.deinit();
        s.gpa.destroy(s);
    }

    pub fn site(s: *Store, name: []const u8) ?*Site {
        return s.sites.getPtr(name);
    }

    pub fn zone(s: *Store, st: *Site, name: []const u8) !*const tz.Zone {
        const ma = s.meta.allocator();
        const gop = try st.zones.getOrPut(ma, name);
        if (!gop.found_existing) {
            gop.key_ptr.* = try ma.dupe(u8, name);
            gop.value_ptr.* = try tz.load(ma, s.io, name);
        }
        return gop.value_ptr;
    }

    /// The dictionary of dimension d of a part, decoded once and kept. Main thread only.
    pub fn dict(s: *Store, p: *Part, d: usize) !*Dict {
        if (p.dicts[d]) |x| return x;
        const b = try readSec(s.gpa, s.io, p, ps_dict0 + d, &s.sbuf);
        p.dicts[d] = try decodeDict(s.meta.allocator(), b);
        return p.dicts[d].?;
    }

    /// Builds the site's dense visitor numbering: a k-way merge of the parts' sorted user lists, one
    /// chunk per part in memory (Go: buildIndex). Numbers ascend with the id.
    pub fn ensureIndex(s: *Store, st: *Site) !void {
        if (st.indexed) return;
        const gpa = s.gpa;
        const Cursor = struct {
            hi: u64 = 0,
            lo: u64 = 0,
            part: u32,
            code: u32 = 0,
            chunk: u32 = 0,
            pos: u32 = 0,
            buf: []u8,
        };
        const Ctx = struct {
            fn lt(_: void, a: *Cursor, b: *Cursor) std.math.Order {
                if (a.hi != b.hi) return std.math.order(a.hi, b.hi);
                return std.math.order(a.lo, b.lo);
            }
        };
        var heap: std.PriorityQueue(*Cursor, void, Ctx.lt) = .empty;
        defer heap.deinit(gpa);
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        const ta = arena.allocator();
        var sb: SecBuf = .{};
        defer {
            if (sb.raw.len > 0) gpa.free(sb.raw);
            if (sb.dec.len > 0) gpa.free(sb.dec);
        }
        const loadChunk = struct {
            fn f(st2: *Store, p: *Part, c: *Cursor, b: *SecBuf) !void {
                const raw = try readSec(st2.gpa, st2.io, p, p.userSec(c.chunk), b);
                const want: usize = @min(p.n_users - c.chunk * user_chunk, user_chunk);
                if (raw.len != 16 * want) return error.PartCorrupt;
                @memcpy(c.buf[0..raw.len], raw);
                c.pos = 0;
            }
        }.f;
        for (st.parts.items, 0..) |*p, pi| {
            p.dense = try s.meta.allocator().alloc(u32, p.n_users);
            if (p.n_users == 0) continue;
            const c = try ta.create(Cursor);
            c.* = .{ .part = @intCast(pi), .buf = try ta.alloc(u8, 16 * user_chunk) };
            try loadChunk(s, p, c, &sb);
            c.hi = std.mem.readInt(u64, c.buf[0..8], .big);
            c.lo = std.mem.readInt(u64, c.buf[8..16], .big);
            try heap.push(gpa, c);
        }
        var n: u32 = 0;
        var first = true;
        var phi: u64 = 0;
        var plo: u64 = 0;
        while (heap.peek()) |c| {
            if (first or c.hi != phi or c.lo != plo) {
                if (!first) {
                    // ids must ascend within a part; across parts equal ids share a number
                    if (c.hi < phi or (c.hi == phi and c.lo < plo)) return error.PartCorrupt;
                    n += 1;
                }
                first = false;
                phi = c.hi;
                plo = c.lo;
            }
            const p = &st.parts.items[c.part];
            p.dense[c.code] = n;
            c.code += 1;
            c.pos += 1;
            if (c.code >= p.n_users) {
                _ = heap.pop();
                continue;
            }
            if (c.pos >= @as(usize, @min(p.n_users - c.chunk * user_chunk, user_chunk))) {
                c.chunk += 1;
                try loadChunk(s, p, c, &sb);
            }
            const u = c.buf[c.pos * 16 ..][0..16];
            const hi = std.mem.readInt(u64, u[0..8], .big);
            const lo = std.mem.readInt(u64, u[8..16], .big);
            if (hi < c.hi or (hi == c.hi and lo <= c.lo)) return error.PartCorrupt; // not sorted
            c.hi = hi;
            c.lo = lo;
            // re-sift: pop and push keeps the queue API simple
            _ = heap.pop();
            try heap.push(gpa, c);
        }
        st.n_dense = if (first) 0 else n + 1;
        st.indexed = true;
    }
};
