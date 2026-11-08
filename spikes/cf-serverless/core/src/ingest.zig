//! Ingest: tracker payload + request facts (UA, IP, geo, time, daily salt) -> one raw event.
//! Everything here is pure: the host supplies the facts it has (request.cf, headers, clock, salt).
const std = @import("std");
const ev = @import("event.zig");
const Allocator = std.mem.Allocator;
const D = ev.Dim;

pub const Facts = struct {
    body: []const u8 = "",
    ua: []const u8 = "",
    ip: []const u8 = "",
    country: []const u8 = "",
    city: []const u8 = "",
    ts: i64 = 0,
    salt: []const u8 = "", // 32 hex chars: the salt of ts's UTC day
    sites: ?[]const []const u8 = null, // allowlist; null accepts any site
};

const Payload = struct {
    d: []const u8 = "", // site id
    u: []const u8 = "", // page URL
    r: ?[]const u8 = null, // referrer URL
    s: ?[]const u8 = null, // screen class from the tracker (humble's script.js)
    n: ?[]const u8 = null, // custom event name; absent or "pageview" = pageview
    p: ?std.json.Value = null, // custom event props (object or string)
};

pub const IngestError = error{ BadPayload, UnknownSite, Bot, BadSalt, OutOfMemory };

pub const Url = struct { host: []const u8 = "", path: []const u8 = "", query: []const u8 = "" };

pub fn parseUrl(s: []const u8) Url {
    var u: Url = .{};
    var rest = s;
    if (std.mem.indexOf(u8, rest, "://")) |i| rest = rest[i + 3 ..] else return u;
    const hend = std.mem.indexOfAny(u8, rest, "/?#") orelse rest.len;
    var host = rest[0..hend];
    if (std.mem.lastIndexOfScalar(u8, host, '@')) |i| host = host[i + 1 ..];
    if (std.mem.lastIndexOfScalar(u8, host, ':')) |i| {
        if (std.mem.indexOfScalar(u8, host, ']') == null or std.mem.lastIndexOfScalar(u8, host, ']').? < i) host = host[0..i];
    }
    u.host = host;
    rest = rest[hend..];
    if (std.mem.indexOfScalar(u8, rest, '#')) |i| rest = rest[0..i];
    const qi = std.mem.indexOfScalar(u8, rest, '?') orelse rest.len;
    u.path = if (qi == 0) "/" else rest[0..qi];
    if (qi < rest.len) u.query = rest[qi + 1 ..];
    return u;
}

fn lower(a: Allocator, s: []const u8) ![]const u8 {
    var need = false;
    for (s) |c| if (c >= 'A' and c <= 'Z') {
        need = true;
    };
    if (!need) return s;
    const out = try a.alloc(u8, s.len);
    for (s, 0..) |c, i| out[i] = std.ascii.toLower(c);
    return out;
}

fn hexval(c: u8) ?u8 {
    return switch (c) {
        '0'...'9' => c - '0',
        'a'...'f' => c - 'a' + 10,
        'A'...'F' => c - 'A' + 10,
        else => null,
    };
}

fn urlDecode(a: Allocator, s: []const u8) ![]const u8 {
    if (std.mem.indexOfAny(u8, s, "%+") == null) return s;
    var out = try a.alloc(u8, s.len);
    var j: usize = 0;
    var i: usize = 0;
    while (i < s.len) : (i += 1) {
        if (s[i] == '+') {
            out[j] = ' ';
        } else if (s[i] == '%' and i + 2 < s.len and hexval(s[i + 1]) != null and hexval(s[i + 2]) != null) {
            out[j] = hexval(s[i + 1]).? * 16 + hexval(s[i + 2]).?;
            i += 2;
        } else out[j] = s[i];
        j += 1;
    }
    const r = out[0..j];
    if (!std.unicode.utf8ValidateSlice(r) or std.mem.indexOfScalar(u8, r, 0) != null) return s;
    return r;
}

fn queryParam(a: Allocator, q: []const u8, key: []const u8) ![]const u8 {
    var it = std.mem.splitScalar(u8, q, '&');
    while (it.next()) |kv| {
        const eq = std.mem.indexOfScalar(u8, kv, '=') orelse continue;
        if (std.mem.eql(u8, kv[0..eq], key)) return urlDecode(a, kv[eq + 1 ..]);
    }
    return "";
}

pub const Ua = struct { browser: []const u8 = "", browser_version: []const u8 = "", os: []const u8 = "", os_version: []const u8 = "" };

fn tokenAfter(s: []const u8, key: []const u8) ?[]const u8 {
    const i = std.mem.indexOf(u8, s, key) orelse return null;
    const rest = s[i + key.len ..];
    const e = std.mem.indexOfAny(u8, rest, " ;)") orelse rest.len;
    return rest[0..e];
}

fn underscoresToDots(a: Allocator, s: []const u8) ![]const u8 {
    if (std.mem.indexOfScalar(u8, s, '_') == null) return s;
    const out = try a.dupe(u8, s);
    for (out) |*c| if (c.* == '_') {
        c.* = '.';
    };
    return out;
}

/// A deliberately small UA parser (~80 lines): the 8 browsers and 6 OS families that cover nearly all
/// blog traffic. Order matters: Edge/Opera/Samsung/Yandex/Brave UAs also contain "Chrome/".
pub fn parseUa(a: Allocator, s: []const u8) !Ua {
    var u: Ua = .{};
    const browsers = [_]struct { key: []const u8, name: []const u8 }{
        .{ .key = "Edg/", .name = "Edge" },       .{ .key = "EdgA/", .name = "Edge" },      .{ .key = "EdgiOS/", .name = "Edge" },
        .{ .key = "OPR/", .name = "Opera" },      .{ .key = "SamsungBrowser/", .name = "Samsung Internet" },
        .{ .key = "YaBrowser/", .name = "Yandex" }, .{ .key = "Brave/", .name = "Brave" },
        .{ .key = "Firefox/", .name = "Firefox" }, .{ .key = "FxiOS/", .name = "Firefox" },
        .{ .key = "CriOS/", .name = "Chrome" },   .{ .key = "Chrome/", .name = "Chrome" },
    };
    for (browsers) |b| if (tokenAfter(s, b.key)) |v| {
        u.browser = b.name;
        u.browser_version = v;
        break;
    };
    if (u.browser.len == 0 and std.mem.indexOf(u8, s, "Safari/") != null) {
        if (tokenAfter(s, "Version/")) |v| {
            u.browser = "Safari";
            u.browser_version = v;
        }
    }
    if (tokenAfter(s, "iPhone OS ") orelse tokenAfter(s, "CPU OS ")) |v| {
        u.os = "iOS";
        u.os_version = try underscoresToDots(a, v);
    } else if (tokenAfter(s, "Android ")) |v| {
        u.os = "Android";
        u.os_version = v;
    } else if (tokenAfter(s, "Windows NT ")) |v| {
        u.os = "Windows";
        u.os_version = v;
    } else if (tokenAfter(s, "Mac OS X ")) |v| {
        u.os = "macOS";
        u.os_version = try underscoresToDots(a, v);
    } else if (std.mem.indexOf(u8, s, "CrOS ")) |i| {
        u.os = "ChromeOS";
        var it = std.mem.tokenizeAny(u8, s[i + 5 ..], " ;)");
        _ = it.next(); // architecture
        u.os_version = it.next() orelse "";
    } else if (std.mem.indexOf(u8, s, "Linux") != null) {
        u.os = "Linux";
    }
    return u;
}

pub fn isBot(ua: []const u8) bool {
    if (ua.len == 0) return true;
    const needles = [_][]const u8{ "bot", "crawl", "spider", "slurp", "headless", "lighthouse", "curl/", "wget", "python", "go-http", "preview", "monitor" };
    var buf: [512]u8 = undefined;
    const n = @min(ua.len, buf.len);
    for (ua[0..n], 0..) |c, i| buf[i] = std.ascii.toLower(c);
    for (needles) |nd| if (std.mem.indexOf(u8, buf[0..n], nd) != null) return true;
    return false;
}

/// Visitor id: SHA-256(daily salt | site | IP | UA) truncated to 16 bytes. The salt lives in D1, rotates at
/// UTC midnight and is deleted after its day (plus the late-arrival window), so ids cannot be linked
/// across days and cannot be recomputed from a stored IP: neither the IP nor the full UA is ever stored.
pub fn visitorId(salt: [16]u8, ip: []const u8, ua: []const u8, site: []const u8) [16]u8 {
    var h = std.crypto.hash.sha2.Sha256.init(.{});
    h.update(&salt);
    h.update(site);
    h.update(&[_]u8{0});
    h.update(ip);
    h.update(&[_]u8{0});
    h.update(ua);
    var full: [32]u8 = undefined;
    h.final(&full);
    return full[0..16].*;
}

pub fn parseSalt(hex: []const u8) ?[16]u8 {
    if (hex.len != 32) return null;
    var out: [16]u8 = undefined;
    for (0..16) |i| {
        const hi = hexval(hex[2 * i]) orelse return null;
        const lo = hexval(hex[2 * i + 1]) orelse return null;
        out[i] = hi * 16 + lo;
    }
    return out;
}

pub fn build(a: Allocator, f: Facts) IngestError!ev.Event {
    const pl = std.json.parseFromSliceLeaky(Payload, a, f.body, .{ .ignore_unknown_fields = true }) catch return error.BadPayload;
    if (pl.d.len == 0 or pl.u.len == 0) return error.BadPayload;
    if (f.sites) |sites| {
        var ok = false;
        for (sites) |s| if (std.mem.eql(u8, s, pl.d)) {
            ok = true;
        };
        if (!ok) return error.UnknownSite;
    }
    if (isBot(f.ua)) return error.Bot;
    const salt = parseSalt(f.salt) orelse return error.BadSalt;
    var e: ev.Event = .{ .site = pl.d, .ts = f.ts };
    const page = parseUrl(pl.u);
    if (page.host.len == 0) return error.BadPayload;
    e.strs[@intFromEnum(D.host)] = try lower(a, page.host);
    e.strs[@intFromEnum(D.path)] = try urlDecode(a, page.path);
    if (pl.r) |r| if (r.len > 0) {
        const ref = parseUrl(r);
        const rh = try lower(a, ref.host);
        if (!std.mem.eql(u8, rh, e.strs[@intFromEnum(D.host)])) { // internal navigation is not a referral
            e.strs[@intFromEnum(D.ref_host)] = rh;
            e.strs[@intFromEnum(D.ref_path)] = if (rh.len > 0) try urlDecode(a, ref.path) else "";
        }
    };
    e.strs[@intFromEnum(D.utm_medium)] = try queryParam(a, page.query, "utm_medium");
    e.strs[@intFromEnum(D.utm_source)] = try queryParam(a, page.query, "utm_source");
    e.strs[@intFromEnum(D.utm_campaign)] = try queryParam(a, page.query, "utm_campaign");
    e.strs[@intFromEnum(D.utm_content)] = try queryParam(a, page.query, "utm_content");
    e.strs[@intFromEnum(D.utm_term)] = try queryParam(a, page.query, "utm_term");
    e.strs[@intFromEnum(D.country)] = f.country;
    e.strs[@intFromEnum(D.city)] = f.city;
    const ua = try parseUa(a, f.ua);
    e.strs[@intFromEnum(D.os)] = ua.os;
    e.strs[@intFromEnum(D.os_version)] = ua.os_version;
    e.strs[@intFromEnum(D.browser)] = ua.browser;
    e.strs[@intFromEnum(D.browser_version)] = ua.browser_version;
    if (pl.s) |s| {
        e.strs[@intFromEnum(D.device)] = if (std.mem.eql(u8, s, "mobile")) "mobile" else if (std.mem.eql(u8, s, "tablet")) "tablet" else if (std.mem.eql(u8, s, "desktop") or std.mem.eql(u8, s, "laptop")) "desktop" else "";
    }
    if (pl.n) |n| if (n.len > 0 and !std.mem.eql(u8, n, "pageview")) {
        e.typ = ev.type_custom;
        e.strs[@intFromEnum(D.event_name)] = n;
        if (pl.p) |p| {
            e.strs[@intFromEnum(D.props)] = switch (p) {
                .string => |s| s,
                .null => "",
                else => std.json.Stringify.valueAlloc(a, p, .{}) catch return error.OutOfMemory,
            };
        }
    };
    e.user = visitorId(salt, f.ip, f.ua, e.site);
    if (!ev.validate(&e)) return error.BadPayload;
    return e;
}

test "ua" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const u = try parseUa(a, "Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1");
    try std.testing.expectEqualStrings("iOS", u.os);
    try std.testing.expectEqualStrings("17.2", u.os_version);
    try std.testing.expectEqualStrings("Safari", u.browser);
    const w = try parseUa(a, "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.1");
    try std.testing.expectEqualStrings("Edge", w.browser);
    try std.testing.expectEqualStrings("130.0.1", w.browser_version);
    try std.testing.expectEqualStrings("10.0", w.os_version);
    const url = parseUrl("https://A.example.com:8080/blog/x?utm_source=hn#top");
    try std.testing.expectEqualStrings("/blog/x", url.path);
    try std.testing.expectEqualStrings("utm_source=hn", url.query);
}
