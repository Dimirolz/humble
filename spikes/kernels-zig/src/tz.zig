//! Time zones as Go's time package sees them: TZif transitions (parsed by std.tz) plus the POSIX TZ
//! footer for instants after the last transition (Go's tzset; std has no evaluator for it), read from
//! /usr/share/zoneinfo as Go does on this system.
const std = @import("std");

pub const omega: i64 = std.math.maxInt(i64);
const sec_per_day: i64 = 86400;

const RuleKind = enum { julian, doy, mwd };
const Rule = struct { kind: RuleKind, day: i32 = 0, week: i32 = 0, mon: i32 = 0, time: i32 = 7200 };

const Extend = struct {
    std_off: i32,
    has_dst: bool = false,
    dst_off: i32 = 0,
    start: Rule = undefined,
    end: Rule = undefined,
};

pub const Zone = struct {
    tx: []i64 = &.{}, // seconds
    tx_off: []i32 = &.{}, // offset in force from tx[i]
    first_off: i32 = 0, // before the first transition
    extend: ?Extend = null,

    pub const Lookup = struct { off: i32, end: i64 };

    /// Offset (seconds east of UTC) at sec, and the end of that offset's span (exclusive, seconds),
    /// or omega. Same results as Go's Location.lookup.
    pub fn lookup(z: *const Zone, sec: i64) Lookup {
        // Go ignores the footer when there are no transitions.
        if (z.tx.len == 0) return .{ .off = z.first_off, .end = omega };
        if (sec < z.tx[0]) return .{ .off = z.first_off, .end = z.tx[0] };
        var lo: usize = 0;
        var hi: usize = z.tx.len;
        var end: i64 = omega;
        while (hi - lo > 1) {
            const m = (lo + hi) / 2;
            if (sec < z.tx[m]) {
                end = z.tx[m];
                hi = m;
            } else lo = m;
        }
        if (lo == z.tx.len - 1) {
            if (z.extend) |e| return evalExtend(e, z.tx[lo], sec);
        }
        return .{ .off = z.tx_off[lo], .end = end };
    }
};

pub const utc: Zone = .{};

fn isLeap(y: i64) bool {
    return @mod(y, 4) == 0 and (@mod(y, 100) != 0 or @mod(y, 400) == 0);
}

const days_before = [_]i32{ 0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334, 365 };

fn daysIn(mon: i32, year: i64) i32 {
    if (mon == 2 and isLeap(year)) return 29;
    return days_before[@intCast(mon)] - days_before[@intCast(mon - 1)];
}

/// Days since 1970-01-01 of a civil date (Howard Hinnant's algorithm).
pub fn daysFromCivil(y0: i64, m: i64, d: i64) i64 {
    const y = if (m <= 2) y0 - 1 else y0;
    const era = @divFloor(y, 400);
    const yoe = y - era * 400;
    const mp = @mod(m + 9, 12);
    const doy = @divFloor(153 * mp + 2, 5) + d - 1;
    const doe = yoe * 365 + @divFloor(yoe, 4) - @divFloor(yoe, 100) + doy;
    return era * 146097 + doe - 719468;
}

pub const Civil = struct { y: i64, m: u32, d: u32 };

pub fn civilFromDays(z0: i64) Civil {
    const z = z0 + 719468;
    const era = @divFloor(z, 146097);
    const doe = z - era * 146097;
    const yoe = @divFloor(doe - @divFloor(doe, 1460) + @divFloor(doe, 36524) - @divFloor(doe, 146096), 365);
    const y = yoe + era * 400;
    const doy = doe - (365 * yoe + @divFloor(yoe, 4) - @divFloor(yoe, 100));
    const mp = @divFloor(5 * doy + 2, 153);
    const d = doy - @divFloor(153 * mp + 2, 5) + 1;
    const m = if (mp < 10) mp + 3 else mp - 9;
    return .{ .y = if (m <= 2) y + 1 else y, .m = @intCast(m), .d = @intCast(d) };
}

fn ruleTime(year: i64, r: Rule, off: i32) i64 {
    var s: i64 = 0;
    switch (r.kind) {
        .julian => {
            s = @as(i64, r.day - 1) * sec_per_day;
            if (isLeap(year) and r.day >= 60) s += sec_per_day;
        },
        .doy => s = @as(i64, r.day) * sec_per_day,
        .mwd => {
            // Zeller's congruence, as in Go's tzruleTime.
            const m1 = @mod(r.mon + 9, 12) + 1;
            var yy0 = year;
            if (r.mon <= 2) yy0 -= 1;
            const yy1 = @divTrunc(yy0, 100);
            const yy2 = @rem(yy0, 100);
            var dow = @rem(@divTrunc(26 * @as(i64, m1) - 2, 10) + 1 + yy2 + @divTrunc(yy2, 4) + @divTrunc(yy1, 4) - 2 * yy1, 7);
            if (dow < 0) dow += 7;
            var d: i64 = r.day - dow;
            if (d < 0) d += 7;
            var i: i32 = 1;
            while (i < r.week) : (i += 1) {
                if (d + 7 >= daysIn(r.mon, year)) break;
                d += 7;
            }
            d += days_before[@intCast(r.mon - 1)];
            if (isLeap(year) and r.mon > 2) d += 1;
            s = d * sec_per_day;
        },
    }
    return s + r.time - off;
}

fn evalExtend(e: Extend, last_tx: i64, sec: i64) Zone.Lookup {
    if (!e.has_dst) return .{ .off = e.std_off, .end = omega };
    const days = @divFloor(sec, sec_per_day);
    const year = civilFromDays(days).y;
    const abs = daysFromCivil(year, 1, 1) * sec_per_day; // start of the UTC year
    const ysec = sec - abs;
    var start_sec = ruleTime(year, e.start, e.std_off);
    var end_sec = ruleTime(year, e.end, e.dst_off);
    var std_off = e.std_off;
    var dst_off = e.dst_off;
    if (end_sec < start_sec) {
        std.mem.swap(i64, &start_sec, &end_sec);
        std.mem.swap(i32, &std_off, &dst_off);
    }
    _ = last_tx;
    if (ysec < start_sec) return .{ .off = std_off, .end = start_sec + abs };
    if (ysec >= end_sec) return .{ .off = std_off, .end = abs + 365 * sec_per_day };
    return .{ .off = dst_off, .end = end_sec + abs };
}

// ---- POSIX TZ string parsing (Go's tzsetName/tzsetOffset/tzsetRule) ----

const P = struct {
    s: []const u8,
    fn peek(p: *P) ?u8 {
        return if (p.s.len > 0) p.s[0] else null;
    }
};

fn parseName(p: *P) bool {
    if (p.s.len == 0) return false;
    if (p.s[0] != '<') {
        var i: usize = 0;
        while (i < p.s.len) : (i += 1) {
            switch (p.s[i]) {
                '0'...'9', ',', '-', '+' => break,
                else => {},
            }
        }
        if (i < 3) return false;
        p.s = p.s[i..];
        return true;
    }
    const e = std.mem.indexOfScalar(u8, p.s, '>') orelse return false;
    p.s = p.s[e + 1 ..];
    return true;
}

fn parseNum(p: *P, lo: i32, hi: i32) ?i32 {
    var n: i32 = 0;
    var i: usize = 0;
    while (i < p.s.len and p.s[i] >= '0' and p.s[i] <= '9') : (i += 1) {
        n = n * 10 + (p.s[i] - '0');
        if (n > hi) return null;
    }
    if (i == 0 or n < lo) return null;
    p.s = p.s[i..];
    return n;
}

fn parseOffset(p: *P) ?i32 {
    if (p.s.len == 0) return null;
    var neg = false;
    if (p.s[0] == '+') {
        p.s = p.s[1..];
    } else if (p.s[0] == '-') {
        neg = true;
        p.s = p.s[1..];
    }
    const h = parseNum(p, 0, 24 * 7) orelse return null;
    var off = h * 3600;
    if (p.peek() == @as(u8, ':')) {
        p.s = p.s[1..];
        const m = parseNum(p, 0, 59) orelse return null;
        off += m * 60;
        if (p.peek() == @as(u8, ':')) {
            p.s = p.s[1..];
            const s = parseNum(p, 0, 59) orelse return null;
            off += s;
        }
    }
    return if (neg) -off else off;
}

fn parseRule(p: *P) ?Rule {
    var r: Rule = undefined;
    if (p.peek() == @as(u8, 'J')) {
        p.s = p.s[1..];
        r = .{ .kind = .julian, .day = parseNum(p, 1, 365) orelse return null };
    } else if (p.peek() == @as(u8, 'M')) {
        p.s = p.s[1..];
        const mon = parseNum(p, 1, 12) orelse return null;
        if (p.peek() != @as(u8, '.')) return null;
        p.s = p.s[1..];
        const week = parseNum(p, 1, 5) orelse return null;
        if (p.peek() != @as(u8, '.')) return null;
        p.s = p.s[1..];
        const day = parseNum(p, 0, 6) orelse return null;
        r = .{ .kind = .mwd, .mon = mon, .week = week, .day = day };
    } else {
        r = .{ .kind = .doy, .day = parseNum(p, 0, 365) orelse return null };
    }
    r.time = 7200;
    if (p.peek() == @as(u8, '/')) {
        p.s = p.s[1..];
        r.time = parseOffset(p) orelse return null;
    }
    return r;
}

pub fn parseExtend(s0: []const u8) ?Extend {
    var p: P = .{ .s = s0 };
    if (!parseName(&p)) return null;
    var e: Extend = .{ .std_off = -(parseOffset(&p) orelse return null) };
    if (p.s.len == 0 or p.s[0] == ',') return e;
    if (!parseName(&p)) return null;
    if (p.s.len == 0 or p.s[0] == ',') {
        e.dst_off = e.std_off + 3600;
    } else {
        e.dst_off = -(parseOffset(&p) orelse return null);
    }
    var rules = p.s;
    if (rules.len == 0) rules = ",M3.2.0,M11.1.0";
    if (rules[0] != ',' and rules[0] != ';') return null;
    p.s = rules[1..];
    e.start = parseRule(&p) orelse return null;
    if (p.peek() != @as(u8, ',')) return null;
    p.s = p.s[1..];
    e.end = parseRule(&p) orelse return null;
    if (p.s.len != 0) return null;
    e.has_dst = true;
    return e;
}

/// Loads a zone from /usr/share/zoneinfo (or "UTC"). Memory comes from the long-lived allocator.
pub fn load(gpa: std.mem.Allocator, io: std.Io, name: []const u8) !Zone {
    if (name.len == 0 or std.mem.eql(u8, name, "UTC")) return utc;
    if (std.mem.indexOf(u8, name, "..") != null or name[0] == '/') return error.BadZone;
    var path_buf: [256]u8 = undefined;
    const path = try std.fmt.bufPrint(&path_buf, "/usr/share/zoneinfo/{s}", .{name});
    const data = try std.Io.Dir.cwd().readFileAlloc(io, path, gpa, .limited(1 << 20));
    defer gpa.free(data);
    var r: std.Io.Reader = .fixed(data);
    var t = try std.tz.Tz.parse(gpa, &r);
    defer t.deinit();
    var z: Zone = .{};
    z.tx = try gpa.alloc(i64, t.transitions.len);
    z.tx_off = try gpa.alloc(i32, t.transitions.len);
    for (t.transitions, 0..) |tr, i| {
        z.tx[i] = tr.ts;
        z.tx_off[i] = tr.timetype.offset;
    }
    // Go's lookupFirstZone, case 3: the first non-DST type (instants before 1900 do not occur here).
    z.first_off = if (t.timetypes.len > 0) t.timetypes[0].offset else 0;
    for (t.timetypes) |tt| {
        if (!tt.isDst()) {
            z.first_off = tt.offset;
            break;
        }
    }
    if (t.footer) |f| z.extend = parseExtend(f);
    return z;
}

test "civil" {
    try std.testing.expectEqual(@as(i64, 0), daysFromCivil(1970, 1, 1));
    const c = civilFromDays(daysFromCivil(2025, 3, 9));
    try std.testing.expect(c.y == 2025 and c.m == 3 and c.d == 9);
}

test "posix rules" {
    const e = parseExtend("EST5EDT,M3.2.0,M11.1.0").?;
    // 2025-03-09 07:00 UTC is 02:00 EST: DST starts.
    const t = daysFromCivil(2025, 3, 9) * 86400 + 7 * 3600;
    try std.testing.expectEqual(@as(i32, -5 * 3600), evalExtend(e, 0, t - 1).off);
    try std.testing.expectEqual(t, evalExtend(e, 0, t - 1).end);
    try std.testing.expectEqual(@as(i32, -4 * 3600), evalExtend(e, 0, t).off);
    const lh = parseExtend("<+1030>-10:30<+11>-11,M10.1.0,M4.1.0").?;
    try std.testing.expectEqual(@as(i32, 39600), lh.dst_off);
}
