//! The raw event and its encoding. Byte-compatible with go-columnar-v3's log record (store/event.go:
//! appendEvent with kind 1 and an LSN), so the Go oracle can decode the very bytes the Worker stored.
const std = @import("std");
const enc = @import("enc.zig");
const Allocator = std.mem.Allocator;

pub const type_pageview: u8 = 0;
pub const type_custom: u8 = 1;

pub const Dim = enum(u8) { path, host, ref_host, ref_path, country, city, os, os_version, browser, browser_version, device, utm_medium, utm_source, utm_campaign, utm_content, utm_term, event_name, props };
pub const dim_names = [_][]const u8{ "path", "host", "ref_host", "ref_path", "country", "city", "os", "os_version", "browser", "browser_version", "device", "utm_medium", "utm_source", "utm_campaign", "utm_content", "utm_term", "event_name", "props" };
pub const ndims = dim_names.len;

pub fn dimIndex(name: []const u8) ?usize {
    for (dim_names, 0..) |n, i| if (std.mem.eql(u8, n, name)) return i;
    return null;
}

pub const day_us: i64 = 86_400_000_000;
pub const gap_us: i64 = 1_800_000_000; // session inactivity timeout, 30 minutes
pub const min_ts: i64 = 946684800000000; // 2000-01-01
pub const max_ts: i64 = 4102444800000000; // 2100-01-01
pub const max_str: usize = 1 << 16;

pub const Event = struct {
    typ: u8 = type_pageview,
    site: []const u8 = "",
    ts: i64 = 0,
    user: [16]u8 = @splat(0),
    strs: [ndims][]const u8 = @splat(""),
};

pub fn dayOf(ts: i64) i64 {
    return @divFloor(ts, day_us);
}

pub fn validate(e: *const Event) bool {
    if (e.site.len == 0 or e.site.len > 255 or !std.unicode.utf8ValidateSlice(e.site)) return false;
    if (e.ts < min_ts or e.ts >= max_ts) return false;
    if (e.typ > type_custom) return false;
    for (e.strs) |s| {
        if (s.len > max_str or !std.unicode.utf8ValidateSlice(s)) return false;
        if (std.mem.indexOfScalar(u8, s, 0) != null) return false;
    }
    return true;
}

pub fn encode(b: *enc.Buf, a: Allocator, e: *const Event) !void {
    try b.append(a, 1); // kindEvent
    try enc.putUvarint(b, a, 1); // LSN: the raw log's row id is the real position; v3 needs a nonzero one
    try enc.putStr(b, a, e.site);
    try b.append(a, e.typ);
    try enc.putVarint(b, a, e.ts);
    try b.appendSlice(a, &e.user);
    try b.append(a, 0); // no stable id: a cookieless tracker has none
    var n: usize = ndims;
    while (n > 0 and e.strs[n - 1].len == 0) n -= 1;
    try enc.putUvarint(b, a, n);
    for (e.strs[0..n]) |s| try enc.putStr(b, a, s);
}

/// Decodes one record; strings are views into b.
pub fn decode(b: []const u8) enc.Error!Event {
    var e: Event = .{};
    if (b.len < 2 or b[0] != 1) return error.BadEncoding;
    var p: usize = 1;
    _ = try enc.uvarint(b, &p);
    e.site = try enc.str(b, &p);
    if (p >= b.len) return error.BadEncoding;
    e.typ = b[p];
    p += 1;
    e.ts = try enc.varint(b, &p);
    if (b.len - p < 17) return error.BadEncoding;
    @memcpy(&e.user, b[p .. p + 16]);
    const has = b[p + 16];
    p += 17;
    if (has > 1) return error.BadEncoding;
    if (has == 1) {
        if (b.len - p < 16) return error.BadEncoding;
        p += 16; // a stable id (v3 records may carry one) is ignored
    }
    const n = try enc.uvarint(b, &p);
    if (n > 1024) return error.BadEncoding;
    var i: usize = 0;
    while (i < n) : (i += 1) {
        const s = try enc.str(b, &p);
        if (i < ndims) e.strs[i] = s;
    }
    if (p != b.len) return error.BadEncoding;
    if (!validate(&e)) return error.BadEncoding;
    return e;
}

/// Events travel between host and core as u32-LE length-prefixed records.
pub fn decodeFramed(a: Allocator, b: []const u8) ![]Event {
    var out: std.ArrayList(Event) = .empty;
    var p: usize = 0;
    while (p < b.len) {
        if (b.len - p < 4) return error.BadEncoding;
        const n = std.mem.readInt(u32, b[p..][0..4], .little);
        p += 4;
        if (n > b.len - p) return error.BadEncoding;
        try out.append(a, try decode(b[p .. p + n]));
        p += n;
    }
    return out.items;
}

test "event roundtrip" {
    const a = std.testing.allocator;
    var e: Event = .{ .site = "s", .ts = 1741000000000000, .typ = 1 };
    e.strs[0] = "/x";
    e.strs[16] = "click";
    var b: enc.Buf = .empty;
    defer b.deinit(a);
    try encode(&b, a, &e);
    const d = try decode(b.items);
    try std.testing.expectEqualStrings("/x", d.strs[0]);
    try std.testing.expectEqualStrings("click", d.strs[16]);
    try std.testing.expectEqual(e.ts, d.ts);
}
