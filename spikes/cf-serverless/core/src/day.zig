//! A (site, UTC day) of events as columns: rows sorted by (visitor, ts), sessions derived (30-minute
//! gap; visitor ids rotate daily, so no session crosses midnight), one sorted dictionary per dimension
//! ("" is always code 0), bit-packed codes, stored per visitor when constant per visitor (os, browser,
//! ... are functions of the UA, which is in the visitor hash). No zstd. The blob is one byte string
//! with a column directory up front, so a reader can fetch exactly the columns a query needs.
const std = @import("std");
const enc = @import("enc.zig");
const ev = @import("event.zig");
const Allocator = std.mem.Allocator;
const ndims = ev.ndims;

pub const c_header = 0;
pub const c_ts = 1;
pub const c_typ = 2;
pub const c_user_rows = 3;
pub const c_user_ids = 4;
pub const c_user_sess = 5;
pub const c_sess_rows = 6;
pub const c_sess_pv = 7;
pub const c_sess_dur = 8;
pub const c_sess_entry = 9;
pub const c_sess_exit = 10;
pub const c_dim0 = 11;
pub const ncols = c_dim0 + 2 * ndims;
pub const magic = "HBD1";
pub const dir_len = 8 + 4 * (ncols + 1);

pub fn dictCol(d: usize) usize {
    return c_dim0 + 2 * d;
}
pub fn codesCol(d: usize) usize {
    return c_dim0 + 2 * d + 1;
}

pub const DimData = struct {
    dict: []const []const u8 = &.{},
    dict_n: u32 = 0,
    per_user: bool = false,
    width: u8 = 0,
    codes: []const u32 = &.{}, // per row, or per user if per_user
};

pub const Day = struct {
    site: []const u8 = "",
    day: i64 = 0,
    n: u32 = 0,
    nusers: u32 = 0,
    nsess: u32 = 0,
    ts: []const i64 = &.{},
    typ: []const u8 = &.{},
    user_start: []const u32 = &.{}, // nusers+1 row offsets
    user_ids: []const [16]u8 = &.{},
    user_sess: []const u32 = &.{}, // nusers+1 session offsets
    sess_start: []const u32 = &.{}, // nsess+1 row offsets
    sess_pv: []const u32 = &.{},
    sess_dur: []const i64 = &.{},
    sess_entry: []const u32 = &.{}, // path code of the first pageview ("" = 0 if none)
    sess_exit: []const u32 = &.{},
    dims: [ndims]DimData = @splat(.{}),
    has: [ncols]bool = @splat(false),

    pub fn code(d: *const Day, dim: usize, row: usize, user: usize) u32 {
        const dd = &d.dims[dim];
        return if (dd.per_user) dd.codes[user] else dd.codes[row];
    }
};

const SortCtx = struct {
    evs: []const ev.Event,
    fn less(c: SortCtx, x: u32, y: u32) bool {
        const a = &c.evs[x];
        const b = &c.evs[y];
        switch (std.mem.order(u8, &a.user, &b.user)) {
            .lt => return true,
            .gt => return false,
            .eq => {},
        }
        if (a.ts != b.ts) return a.ts < b.ts;
        return x < y;
    }
};

fn strLess(_: void, a: []const u8, b: []const u8) bool {
    return std.mem.order(u8, a, b) == .lt;
}

pub const BuildError = error{ WrongSiteOrDay, OutOfMemory };

/// Builds a day from events (any order). Ties on (visitor, ts) keep input order: existing rows first,
/// then new ones, as the log's LSN order would.
pub fn build(a: Allocator, site: []const u8, day: i64, evs: []const ev.Event) BuildError!Day {
    var d: Day = .{ .site = site, .day = day };
    const n = evs.len;
    for (evs) |*e| if (!std.mem.eql(u8, e.site, site) or ev.dayOf(e.ts) != day) return error.WrongSiteOrDay;
    const idx = try a.alloc(u32, n);
    for (idx, 0..) |*x, i| x.* = @intCast(i);
    std.mem.sort(u32, idx, SortCtx{ .evs = evs }, SortCtx.less);
    d.n = @intCast(n);
    const ts = try a.alloc(i64, n);
    const typ = try a.alloc(u8, n);
    for (idx, 0..) |src, r| {
        ts[r] = evs[src].ts;
        typ[r] = evs[src].typ;
    }
    d.ts = ts;
    d.typ = typ;
    // visitors and sessions
    var ustart: std.ArrayList(u32) = .empty;
    var uids: std.ArrayList([16]u8) = .empty;
    var usess: std.ArrayList(u32) = .empty;
    var sstart: std.ArrayList(u32) = .empty;
    for (0..n) |r| {
        const newUser = r == 0 or !std.mem.eql(u8, &evs[idx[r]].user, &evs[idx[r - 1]].user);
        if (newUser) {
            try ustart.append(a, @intCast(r));
            try uids.append(a, evs[idx[r]].user);
            try usess.append(a, @intCast(sstart.items.len));
        }
        if (newUser or ts[r] - ts[r - 1] > ev.gap_us) try sstart.append(a, @intCast(r));
    }
    try ustart.append(a, @intCast(n));
    try usess.append(a, @intCast(sstart.items.len));
    try sstart.append(a, @intCast(n));
    d.user_start = ustart.items;
    d.user_ids = uids.items;
    d.user_sess = usess.items;
    d.sess_start = sstart.items;
    d.nusers = @intCast(uids.items.len);
    d.nsess = @intCast(sstart.items.len - 1);
    // dictionaries and codes
    for (0..ndims) |dim| {
        var m: std.StringHashMapUnmanaged(u32) = .empty;
        try m.put(a, "", 0);
        for (evs) |*e| try m.put(a, e.strs[dim], 0);
        const dict = try a.alloc([]const u8, m.count());
        var it = m.keyIterator();
        var k: usize = 0;
        while (it.next()) |key| : (k += 1) dict[k] = key.*;
        std.mem.sort([]const u8, dict, {}, strLess);
        for (dict, 0..) |s, c| m.getPtr(s).?.* = @intCast(c);
        const codes = try a.alloc(u32, n);
        for (idx, 0..) |src, r| codes[r] = m.get(evs[src].strs[dim]).?;
        var per_user = true;
        for (0..d.nusers) |u| {
            const r0 = d.user_start[u];
            for (r0 + 1..d.user_start[u + 1]) |r| if (codes[r] != codes[r0]) {
                per_user = false;
                break;
            };
            if (!per_user) break;
        }
        var dd: DimData = .{ .dict = dict, .dict_n = @intCast(dict.len), .width = enc.widthFor(dict.len), .per_user = per_user, .codes = codes };
        if (per_user) {
            const uc = try a.alloc(u32, d.nusers);
            for (0..d.nusers) |u| uc[u] = codes[d.user_start[u]];
            dd.codes = uc;
        }
        d.dims[dim] = dd;
    }
    // session facts
    const ns = d.nsess;
    const spv = try a.alloc(u32, ns);
    const sdur = try a.alloc(i64, ns);
    const sen = try a.alloc(u32, ns);
    const sex = try a.alloc(u32, ns);
    const pathc = d.dims[@intFromEnum(ev.Dim.path)];
    for (0..d.nusers) |u| {
        for (d.user_sess[u]..d.user_sess[u + 1]) |s| {
            const r0 = d.sess_start[s];
            const r1 = d.sess_start[s + 1];
            spv[s] = 0;
            sen[s] = 0;
            sex[s] = 0;
            sdur[s] = ts[r1 - 1] - ts[r0];
            for (r0..r1) |r| if (typ[r] == ev.type_pageview) {
                const c = if (pathc.per_user) pathc.codes[u] else pathc.codes[r];
                if (spv[s] == 0) sen[s] = c;
                sex[s] = c;
                spv[s] += 1;
            };
        }
    }
    d.sess_pv = spv;
    d.sess_dur = sdur;
    d.sess_entry = sen;
    d.sess_exit = sex;
    d.has = @splat(true);
    return d;
}

pub const Encoded = struct { blob: []u8, offs: [ncols + 1]u32 };

pub fn encode(a: Allocator, d: *const Day) !Encoded {
    var cols: [ncols]enc.Buf = @splat(.empty);
    {
        const b = &cols[c_header];
        try enc.putUvarint(b, a, 1);
        try enc.putStr(b, a, d.site);
        try enc.putVarint(b, a, d.day);
        try enc.putUvarint(b, a, d.n);
        try enc.putUvarint(b, a, d.nusers);
        try enc.putUvarint(b, a, d.nsess);
        for (d.dims) |dd| {
            try b.append(a, @intFromBool(dd.per_user));
            try b.append(a, dd.width);
            try enc.putUvarint(b, a, dd.dict_n);
        }
    }
    const day0 = d.day * ev.day_us;
    for (0..d.nusers) |u| {
        const r0 = d.user_start[u];
        for (r0..d.user_start[u + 1]) |r| {
            const delta = if (r == r0) d.ts[r] - day0 else d.ts[r] - d.ts[r - 1];
            try enc.putUvarint(&cols[c_ts], a, @intCast(delta));
        }
        try enc.putUvarint(&cols[c_user_rows], a, d.user_start[u + 1] - r0);
        try cols[c_user_ids].appendSlice(a, &d.user_ids[u]);
        try enc.putUvarint(&cols[c_user_sess], a, d.user_sess[u + 1] - d.user_sess[u]);
    }
    {
        const t32 = try a.alloc(u32, d.n);
        for (d.typ, 0..) |t, i| t32[i] = t;
        try enc.pack(&cols[c_typ], a, t32, 1);
    }
    for (0..d.nsess) |s| {
        try enc.putUvarint(&cols[c_sess_rows], a, d.sess_start[s + 1] - d.sess_start[s]);
        try enc.putUvarint(&cols[c_sess_pv], a, d.sess_pv[s]);
        try enc.putUvarint(&cols[c_sess_dur], a, @intCast(d.sess_dur[s]));
    }
    const pw = d.dims[@intFromEnum(ev.Dim.path)].width;
    try enc.pack(&cols[c_sess_entry], a, d.sess_entry, pw);
    try enc.pack(&cols[c_sess_exit], a, d.sess_exit, pw);
    for (d.dims, 0..) |dd, dim| {
        for (dd.dict) |s| try enc.putStr(&cols[dictCol(dim)], a, s);
        try enc.pack(&cols[codesCol(dim)], a, dd.codes, dd.width);
    }
    var total: usize = dir_len;
    for (cols) |c| total += c.items.len;
    const blob = try a.alloc(u8, total);
    @memcpy(blob[0..4], magic);
    std.mem.writeInt(u32, blob[4..8], ncols, .little);
    var out: Encoded = .{ .blob = blob, .offs = undefined };
    var off: usize = dir_len;
    for (cols, 0..) |c, i| {
        out.offs[i] = @intCast(off);
        @memcpy(blob[off .. off + c.items.len], c.items);
        off += c.items.len;
    }
    out.offs[ncols] = @intCast(off);
    for (out.offs, 0..) |o, i| std.mem.writeInt(u32, blob[8 + 4 * i ..][0..4], o, .little);
    return out;
}

/// Splits a whole blob into its columns.
pub fn splitBlob(blob: []const u8) enc.Error![ncols]?[]const u8 {
    if (blob.len < dir_len or !std.mem.eql(u8, blob[0..4], magic)) return error.BadEncoding;
    if (std.mem.readInt(u32, blob[4..8], .little) != ncols) return error.BadEncoding;
    var out: [ncols]?[]const u8 = undefined;
    var prev: u32 = dir_len;
    for (0..ncols) |i| {
        const o0 = std.mem.readInt(u32, blob[8 + 4 * i ..][0..4], .little);
        const o1 = std.mem.readInt(u32, blob[8 + 4 * (i + 1) ..][0..4], .little);
        if (o0 != prev or o1 < o0 or o1 > blob.len) return error.BadEncoding;
        out[i] = blob[o0..o1];
        prev = o1;
    }
    return out;
}

fn uvarints(a: Allocator, b: []const u8, n: usize) ![]u32 {
    const out = try a.alloc(u32, n);
    var p: usize = 0;
    for (out) |*x| x.* = try enc.uvarint32(b, &p);
    if (p != b.len) return error.BadEncoding;
    return out;
}

fn offsetsFrom(a: Allocator, counts: []const u32, total: u32) ![]u32 {
    const out = try a.alloc(u32, counts.len + 1);
    var acc: u64 = 0;
    for (counts, 0..) |c, i| {
        out[i] = @intCast(acc);
        if (c == 0) return error.BadEncoding;
        acc += c;
        if (acc > total) return error.BadEncoding;
    }
    if (acc != total) return error.BadEncoding;
    out[counts.len] = total;
    return out;
}

fn maxOf(v: []const u32) u32 {
    var m: u32 = 0;
    for (v) |x| m = @max(m, x);
    return m;
}

/// Decodes the columns that are present (header and user_rows are required). Checks every length,
/// offset and code against the header, so a damaged or hostile blob gives an error, never UB.
pub fn decode(a: Allocator, cols: [ncols]?[]const u8) !Day {
    var d: Day = .{};
    const h = cols[c_header] orelse return error.BadEncoding;
    var p: usize = 0;
    if (try enc.uvarint(h, &p) != 1) return error.BadEncoding;
    d.site = try enc.str(h, &p);
    d.day = try enc.varint(h, &p);
    d.n = try enc.uvarint32(h, &p);
    d.nusers = try enc.uvarint32(h, &p);
    d.nsess = try enc.uvarint32(h, &p);
    if (d.nusers > d.n or d.nsess > d.n or d.nsess < d.nusers or (d.n > 0 and d.nusers == 0)) return error.BadEncoding;
    for (&d.dims) |*dd| {
        if (h.len - p < 2) return error.BadEncoding;
        if (h[p] > 1) return error.BadEncoding;
        dd.per_user = h[p] == 1;
        dd.width = h[p + 1];
        p += 2;
        dd.dict_n = try enc.uvarint32(h, &p);
        if (dd.dict_n == 0 or dd.width != enc.widthFor(dd.dict_n)) return error.BadEncoding;
    }
    if (p != h.len) return error.BadEncoding;
    d.has[c_header] = true;
    const ur = cols[c_user_rows] orelse return error.BadEncoding;
    d.user_start = try offsetsFrom(a, try uvarints(a, ur, d.nusers), d.n);
    d.has[c_user_rows] = true;
    if (cols[c_ts]) |b| {
        const ts = try a.alloc(i64, d.n);
        var q: usize = 0;
        const day0 = d.day * ev.day_us;
        for (0..d.nusers) |u| {
            const r0 = d.user_start[u];
            for (r0..d.user_start[u + 1]) |r| {
                const delta = try enc.uvarint(b, &q);
                if (delta >= ev.day_us) return error.BadEncoding;
                const prev = if (r == r0) day0 else ts[r - 1];
                ts[r] = prev + @as(i64, @intCast(delta));
                if (ts[r] >= day0 + ev.day_us) return error.BadEncoding;
            }
        }
        if (q != b.len) return error.BadEncoding;
        d.ts = ts;
        d.has[c_ts] = true;
    }
    if (cols[c_typ]) |b| {
        const t32 = try a.alloc(u32, d.n);
        try enc.unpack(t32, b, 1);
        const t = try a.alloc(u8, d.n);
        for (t32, 0..) |x, i| t[i] = @intCast(x);
        d.typ = t;
        d.has[c_typ] = true;
    }
    if (cols[c_user_ids]) |b| {
        if (b.len != 16 * @as(usize, d.nusers)) return error.BadEncoding;
        d.user_ids = std.mem.bytesAsSlice([16]u8, b);
        d.has[c_user_ids] = true;
    }
    if (cols[c_user_sess]) |b| {
        d.user_sess = try offsetsFrom(a, try uvarints(a, b, d.nusers), d.nsess);
        d.has[c_user_sess] = true;
    }
    if (cols[c_sess_rows]) |b| {
        if (!d.has[c_user_sess]) return error.BadEncoding;
        d.sess_start = try offsetsFrom(a, try uvarints(a, b, d.nsess), d.n);
        // sessions must nest inside visitors
        for (0..d.nusers + 1) |u| if (d.sess_start[d.user_sess[u]] != d.user_start[u]) return error.BadEncoding;
        d.has[c_sess_rows] = true;
    }
    if (cols[c_sess_pv]) |b| {
        d.sess_pv = try uvarints(a, b, d.nsess);
        d.has[c_sess_pv] = true;
    }
    if (cols[c_sess_dur]) |b| {
        const out = try a.alloc(i64, d.nsess);
        var q: usize = 0;
        for (out) |*x| {
            const v = try enc.uvarint(b, &q);
            if (v >= ev.day_us) return error.BadEncoding;
            x.* = @intCast(v);
        }
        if (q != b.len) return error.BadEncoding;
        d.sess_dur = out;
        d.has[c_sess_dur] = true;
    }
    const pd = d.dims[@intFromEnum(ev.Dim.path)];
    inline for (.{ c_sess_entry, c_sess_exit }) |ci| {
        if (cols[ci]) |b| {
            const out = try a.alloc(u32, d.nsess);
            try enc.unpack(out, b, pd.width);
            if (maxOf(out) >= pd.dict_n) return error.BadEncoding;
            if (ci == c_sess_entry) d.sess_entry = out else d.sess_exit = out;
            d.has[ci] = true;
        }
    }
    for (&d.dims, 0..) |*dd, dim| {
        if (cols[dictCol(dim)]) |b| {
            const dict = try a.alloc([]const u8, dd.dict_n);
            var q: usize = 0;
            for (dict) |*s| s.* = try enc.str(b, &q);
            if (q != b.len) return error.BadEncoding;
            dd.dict = dict;
            d.has[dictCol(dim)] = true;
        }
        if (cols[codesCol(dim)]) |b| {
            const out = try a.alloc(u32, if (dd.per_user) d.nusers else d.n);
            try enc.unpack(out, b, dd.width);
            if (out.len > 0 and maxOf(out) >= dd.dict_n) return error.BadEncoding;
            dd.codes = out;
            d.has[codesCol(dim)] = true;
        }
    }
    return d;
}

/// The events of a fully decoded day, in row order (for recompaction with late events).
pub fn toEvents(a: Allocator, d: *const Day, out: *std.ArrayList(ev.Event)) !void {
    for (d.has) |x| if (!x) return error.BadEncoding;
    try out.ensureUnusedCapacity(a, d.n);
    for (0..d.nusers) |u| {
        for (d.user_start[u]..d.user_start[u + 1]) |r| {
            var e: ev.Event = .{ .typ = d.typ[r], .site = d.site, .ts = d.ts[r], .user = d.user_ids[u] };
            for (0..ndims) |dim| e.strs[dim] = d.dims[dim].dict[d.code(dim, r, u)];
            out.appendAssumeCapacity(e);
        }
    }
}
