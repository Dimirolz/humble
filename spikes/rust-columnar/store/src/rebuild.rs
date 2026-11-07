//! Rebuild with memory bounded by a day (Go: rebuild.go). One pass over the log routes every event's
//! frame to its (site, UTC day), spilling the largest buffers past a budget; then each day is folded
//! into a MemDay and written as a part. Order within a day stays LSN order, so the parts are
//! byte-identical to what compaction produces.

use crate::error::{Error, Result};
use crate::event::*;
use crate::fs::{failpoint, join, Fs, FsRef};
use crate::log::scan_log_frames;
use crate::mem::MemDay;
use crate::varint::{uvarint, varint};
use parking_lot::{Condvar, Mutex};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};

pub fn hex_site(site: &str) -> String {
    let mut s = String::with_capacity(site.len() * 2);
    for b in site.bytes() {
        s.push_str(&format!("{b:02x}"));
    }
    s
}

pub type SiteDay = (String, i64);

pub struct RoutedDay {
    pub key: SiteDay,
    buf: Vec<u8>, // frames [len u32][payload]
    spilled: u64,
    path: String,
}

pub struct DayRouter {
    fs: FsRef,
    dir: String,
    prefix: String,
    used: usize,
    days: HashMap<SiteDay, RoutedDay>,
    pub tombs: Vec<Tombstone>,
}

static ROUTER_IDS: AtomicU64 = AtomicU64::new(0);

impl DayRouter {
    pub fn new(fs: FsRef, tmp: &str) -> Result<DayRouter> {
        fs.mkdir_all(tmp)?;
        Ok(DayRouter { fs, dir: tmp.to_string(), prefix: format!("{}-", ROUTER_IDS.fetch_add(1, Ordering::Relaxed) + 1), used: 0, days: HashMap::new(), tombs: vec![] })
    }

    /// Routes one event frame.
    pub fn add(&mut self, site: &str, ts: i64, payload: &[u8]) -> Result<()> {
        let day = day_of(ts);
        let k = (site.to_string(), day);
        let d = self.days.entry(k.clone()).or_insert_with(|| RoutedDay { key: k, buf: vec![], spilled: 0, path: String::new() });
        d.buf.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        d.buf.extend_from_slice(payload);
        self.used += 4 + payload.len();
        if self.used > crate::config::rebuild_buffer_bytes() {
            return self.spill();
        }
        Ok(())
    }

    fn spill(&mut self) -> Result<()> {
        let mut ds: Vec<(usize, SiteDay)> = self.days.values().filter(|d| !d.buf.is_empty()).map(|d| (d.buf.len(), d.key.clone())).collect();
        ds.sort_by(|a, b| b.0.cmp(&a.0));
        let budget = crate::config::rebuild_buffer_bytes();
        for (_, k) in ds {
            if self.used <= budget / 2 {
                break;
            }
            let d = self.days.get_mut(&k).unwrap();
            spill_day(&*self.fs, &self.dir, &self.prefix, d)?;
            self.used -= d.buf.len();
            d.buf = vec![];
        }
        Ok(())
    }

    pub fn cleanup(&mut self) {
        for d in self.days.values_mut() {
            if !d.path.is_empty() {
                let _ = self.fs.remove(&d.path);
                d.path.clear();
            }
        }
    }

    /// Runs f over all days in (site, day) order, in parallel while the days in flight stay within
    /// the budget.
    pub fn each_day(&mut self, f: &(dyn Fn(&SiteDay, MemDay) -> Result<()> + Sync)) -> Result<()> {
        let mut days: Vec<RoutedDay> = self.days.drain().map(|(_, d)| d).collect();
        days.sort_by(|a, b| a.key.cmp(&b.key));
        let budget = crate::config::rebuild_inflight_bytes() as u64;
        struct St {
            running: usize,
            inflight: u64,
            err: Option<Error>,
        }
        let st = Mutex::new(St { running: 0, inflight: 0, err: None });
        let cond = Condvar::new();
        let fs = &*self.fs;
        let tombs = &self.tombs;
        let leftovers: Mutex<Vec<String>> = Mutex::new(vec![]);
        std::thread::scope(|s| {
            for d in days {
                let sz = d.spilled + d.buf.len() as u64;
                {
                    let mut g = st.lock();
                    while g.err.is_none() && g.running > 0 && (g.running >= 4 || g.inflight + sz > budget) {
                        cond.wait(&mut g);
                    }
                    if g.err.is_some() {
                        if !d.path.is_empty() {
                            leftovers.lock().push(d.path.clone());
                        }
                        // Keep the remaining days' spill files for cleanup.
                        continue;
                    }
                    g.running += 1;
                    g.inflight += sz;
                }
                let (st, cond) = (&st, &cond);
                s.spawn(move || {
                    let mut d = d;
                    let r = load(fs, tombs, &d).and_then(|m| match m {
                        Some(m) => f(&d.key, m),
                        None => Ok(()),
                    });
                    d.buf = vec![];
                    if !d.path.is_empty() {
                        let _ = fs.remove(&d.path);
                    }
                    let mut g = st.lock();
                    g.running -= 1;
                    g.inflight -= sz;
                    if let Err(e) = r {
                        if g.err.is_none() {
                            g.err = Some(e);
                        }
                    }
                    cond.notify_all();
                });
            }
        });
        for p in leftovers.into_inner() {
            let _ = self.fs.remove(&p);
        }
        match st.into_inner().err {
            Some(e) => Err(e),
            None => Ok(()),
        }
    }
}

fn spill_day(fs: &dyn Fs, dir: &str, prefix: &str, d: &mut RoutedDay) -> Result<()> {
    let mut f = if d.path.is_empty() {
        d.path = join(dir, &format!("{prefix}{}-{}.spill", hex_site(&d.key.0), d.key.1));
        fs.create(&d.path)?
    } else {
        fs.open_append(&d.path)?
    };
    f.write(&d.buf)?;
    d.spilled += d.buf.len() as u64;
    failpoint("rebuild-spill");
    Ok(())
}

/// Folds one day into a MemDay, applying the tombstones. None if nothing survives.
fn load(fs: &dyn Fs, tombs: &[Tombstone], d: &RoutedDay) -> Result<Option<MemDay>> {
    let mut head = vec![];
    if !d.path.is_empty() {
        head = fs.read_file(&d.path)?;
        if head.len() as u64 != d.spilled {
            return Err(Error::corrupt(format!("spill file of day {} is {} bytes, expected {}", d.key.1, head.len(), d.spilled)));
        }
    }
    let site = &d.key.0;
    let mut m = MemDay::new(site, d.key.1);
    let dead = |lsn: u64, ts: i64| tombs.iter().any(|t| lsn < t.lsn && t.covers(site, ts));
    for chunk in [&head[..], &d.buf[..]] {
        let mut c = chunk;
        while !c.is_empty() {
            if c.len() < 4 {
                return Err(Error::corrupt("bad spill frame"));
            }
            let n = u32::from_le_bytes(c[..4].try_into().unwrap()) as usize;
            if n > c.len() - 4 {
                return Err(Error::corrupt("bad spill frame"));
            }
            add_payload(&mut m, &c[4..4 + n], site, &dead).map_err(|e| Error::corrupt(format!("event frame: {e}")))?;
            c = &c[4 + n..];
        }
    }
    if m.ts.is_empty() {
        return Ok(None);
    }
    Ok(Some(m))
}

/// The first pass: checks every frame and routes events without materializing them.
pub fn route_log(fs: FsRef, log_dir: &str, tmp: &str, up_to: u64) -> Result<DayRouter> {
    let mut rt = DayRouter::new(fs.clone(), tmp)?;
    let mut sites: HashMap<Vec<u8>, String> = HashMap::new();
    let r = scan_log_frames(&*fs, log_dir, up_to, |r, payload| {
        match r.kind {
            KIND_EVENT => {
                let site = match sites.get(r.site) {
                    Some(s) => s.clone(),
                    None => {
                        let s = String::from_utf8(r.site.to_vec()).map_err(|_| Error::corrupt("event frame: site is not UTF-8"))?;
                        sites.insert(r.site.to_vec(), s.clone());
                        s
                    }
                };
                rt.add(&site, r.ts, payload)?;
            }
            KIND_TOMB => rt.tombs.push(r.tomb.clone().unwrap()),
            _ => {}
        }
        Ok(())
    });
    if let Err(e) = r {
        rt.cleanup();
        return Err(e);
    }
    Ok(rt)
}

const ERR_DECODE: &str = "malformed record";

/// Appends one encoded event; only strings new to this day are copied and validated.
pub fn add_payload(m: &mut MemDay, p: &[u8], site: &str, dead: &dyn Fn(u64, i64) -> bool) -> std::result::Result<(), &'static str> {
    if p.len() < 2 || p[0] != KIND_EVENT {
        return Err(ERR_DECODE);
    }
    let mut b = &p[1..];
    let (lsn, k) = uvarint(b);
    if k <= 0 {
        return Err(ERR_DECODE);
    }
    b = &b[k as usize..];
    let (n, k) = uvarint(b);
    if k <= 0 || n > (b.len() - k as usize) as u64 || &b[k as usize..k as usize + n as usize] != site.as_bytes() {
        return Err(ERR_DECODE);
    }
    b = &b[k as usize + n as usize..];
    if b.is_empty() {
        return Err(ERR_DECODE);
    }
    let typ = b[0];
    if typ > TYPE_CUSTOM {
        return Err(ERR_DECODE);
    }
    b = &b[1..];
    let (ts, k) = varint(b);
    if k <= 0 || !(MIN_TS..MAX_TS).contains(&ts) || day_of(ts) != m.day {
        return Err(ERR_DECODE);
    }
    b = &b[k as usize..];
    if dead(lsn, ts) {
        return Ok(());
    }
    if b.len() < 17 || b[16] > 1 {
        return Err(ERR_DECODE);
    }
    let user: Uuid = b[..16].try_into().unwrap();
    let has = b[16];
    b = &b[17..];
    let mut stable = ZERO_UUID;
    if has == 1 {
        if b.len() < 16 {
            return Err(ERR_DECODE);
        }
        stable = b[..16].try_into().unwrap();
        b = &b[16..];
    }
    let (nd, k) = uvarint(b);
    if k <= 0 || nd > 1024 {
        return Err(ERR_DECODE);
    }
    b = &b[k as usize..];
    let row = m.ts.len();
    for i in 0..nd as usize {
        let (l, k) = uvarint(b);
        if k <= 0 || l > (b.len() - k as usize) as u64 {
            truncate(m, row);
            return Err(ERR_DECODE);
        }
        let sb = &b[k as usize..k as usize + l as usize];
        b = &b[k as usize + l as usize..];
        if i >= NUM_DIMS {
            continue; // a record from a newer writer: unknown dimensions are ignored
        }
        let mut code = 0u32;
        if !sb.is_empty() {
            let s = match std::str::from_utf8(sb) {
                Ok(s) if sb.len() <= MAX_STR && !sb.contains(&0) => s,
                _ => {
                    truncate(m, row);
                    return Err(ERR_DECODE);
                }
            };
            code = m.intern(i, s);
        }
        m.cols[i].push(code);
    }
    if !b.is_empty() {
        truncate(m, row);
        return Err(ERR_DECODE);
    }
    for i in (nd as usize).min(NUM_DIMS)..NUM_DIMS {
        m.cols[i].push(0);
    }
    m.lsn.push(lsn);
    m.ts.push(ts);
    m.typ.push(typ);
    m.user.push(user);
    m.stable.push(stable);
    Ok(())
}

fn truncate(m: &mut MemDay, row: usize) {
    for c in m.cols.iter_mut() {
        c.truncate(row);
    }
}
