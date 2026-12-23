//! One site's data: the log in front, immutable segment files behind it, a manifest that says which files count.
//!
//!   log/<first id>.log     what came in since the manifest was written (log.rs)
//!   seg/<day>-<hash>       segments made by the core, named by their content
//!   tab/<month>-<hash>     small JSON tables, one per month and kind: the days' segment lists; bot and agent counters
//!   tab/titles-<hash>      page titles
//!   manifest               which tables are current and up to which log record they reach; replaced as a whole
//!   notes.json             chart notes (notes.rs), replaced as a whole
//!   salt/<day>             the day's visitor-id salt; deleted two days later, never copied anywhere
//!
//! A commit writes new files, then the manifest, then deletes what it replaced. A crash at any point leaves either
//! the old or the new state, and the log still has everything after it.
use crate::core::{self, op, Res, E};
use crate::js::{hex, sha256, J};
use crate::log::{Log, Rec};
use crate::time::{month_of, now_us, DAY_US};
use crate::{files, obj, traffic};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs::{self, File};
use std::os::unix::fs::FileExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

pub const SLOT_US: i64 = 900_000_000;
const SLOTS_PER_DAY: i64 = 96;
/// bot and agent counters older than this are dropped
const KEEP_DAYS: i64 = 400;
/// a day's salt is kept this many days after it
const SALT_DAYS: i64 = 2;
/// replaced files stay this long, for reads that still hold the older list
const GRACE: Duration = Duration::from_secs(if cfg!(feature = "faults") { 0 } else { 15 * 60 });
/// bot counters that no event carries to the disk are written after this long
const DROPS_EVERY: Duration = Duration::from_secs(1);

pub mod kind {
    pub const EVENT: u8 = 1;
    pub const TITLE: u8 = 2;
    pub const DROP: u8 = 3;
    pub const AGENT: u8 = 4;
    pub const AGENT_VISITOR: u8 = 5;
}

/// One immutable segment: a slice of one UTC day (core/hbcore/src/seg.rs).
#[derive(Clone, Debug, PartialEq)]
pub struct Seg {
    pub k: String,
    pub len: u64,
    pub offs: Vec<u32>,
    pub level: i64,
    pub lo: u64,
    pub hi: u64,
    pub tmin: i64,
    pub tmax: i64,
    pub n: i64,
    pub sealed: bool,
    /// log order of the segment's first event (merges keep log order on ties)
    pub seq: i64,
    /// the summed rollups of a closed day's sealed shards, no columns
    pub rollup_only: bool,
}
#[derive(Clone, Debug, PartialEq)]
pub struct DayRow {
    pub day: i64,
    pub segs: Vec<Seg>,
}
impl Seg {
    pub fn of(j: &J, k: String, seq: i64, rollup_only: bool) -> Seg {
        Seg {
            k, seq, rollup_only,
            len: j.i("len") as u64,
            offs: j.list("offs").iter().map(|x| x.num().unwrap_or(0.0) as u32).collect(),
            level: j.i("level"), lo: j.i("lo") as u64, hi: j.i("hi") as u64, tmin: j.i("tmin"), tmax: j.i("tmax"), n: j.i("n"),
            sealed: j.b("sealed"),
        }
    }
    fn json(&self) -> J {
        obj! {"k": &self.k, "len": self.len, "offs": self.offs.clone(), "level": self.level, "lo": self.lo, "hi": self.hi, "tmin": self.tmin, "tmax": self.tmax,
            "n": self.n, "sealed": self.sealed, "seq": self.seq, "rollup_only": self.rollup_only}
    }
}

/// strings as small numbers, for the counters
#[derive(Default)]
struct Names {
    v: Vec<String>,
    m: HashMap<String, u32>,
}
impl Names {
    fn id(&mut self, s: &str) -> u32 {
        if let Some(i) = self.m.get(s) {
            return *i;
        }
        self.v.push(s.to_string());
        self.m.insert(s.to_string(), self.v.len() as u32 - 1);
        self.v.len() as u32 - 1
    }
}

/// Titles, dropped bots and AI agents: what is not an event. All in memory; the log and the tables have it on disk.
#[derive(Default)]
pub struct Side {
    names: Names,
    titles: HashMap<String, String>,
    /// titles in the queue, not on the disk yet
    coming: HashMap<String, String>,
    pub titles_ver: i64,
    titles_dirty: bool,
    /// (slot, reason) -> hits
    drops: BTreeMap<(i64, u32), i64>,
    /// (slot, agent, 0 page | 1 event, path or event name) -> hits
    hits: BTreeMap<(i64, u32, u8, u32), i64>,
    /// (UTC day, agent, visitor hash) -> slot of the first hit
    seen: BTreeMap<(i64, u32, u64), i64>,
    /// months whose table must be written again
    dirty: BTreeSet<String>,
}
fn slot_month(slot: i64) -> String {
    month_of(slot.div_euclid(SLOTS_PER_DAY))
}
impl Side {
    fn apply(&mut self, kind_: u8, data: &[u8]) {
        let Ok(j) = J::parse(data) else { return };
        let a = j.arr().unwrap_or(&[]);
        let s = |i: usize| a.get(i).and_then(J::str).unwrap_or("");
        let n = |i: usize| a.get(i).and_then(J::num).unwrap_or(0.0) as i64;
        match kind_ {
            kind::TITLE => {
                if self.coming.get(s(0)).map(|t| &t[..]) == Some(s(1)) {
                    self.coming.remove(s(0));
                }
                if self.titles.get(s(0)).map(|t| &t[..]) != Some(s(1)) {
                    self.titles.insert(s(0).into(), s(1).into());
                    self.titles_ver += 1;
                    self.titles_dirty = true;
                }
                return;
            }
            kind::DROP => *self.drops.entry((n(0), self.names.id(s(1)))).or_default() += n(2),
            kind::AGENT => *self.hits.entry((n(0), self.names.id(s(1)), n(2) as u8, self.names.id(s(3)))).or_default() += n(4),
            kind::AGENT_VISITOR => drop(self.seen.entry((n(1), self.names.id(s(2)), u64::from_str_radix(s(3), 16).unwrap_or(0))).or_insert(n(0))),
            _ => return,
        }
        self.dirty.insert(slot_month(n(0)));
    }
    /// one month's table: the same rows as the log records
    fn month(&self, m: &str) -> String {
        let first = crate::time::day_num(&format!("{m}-01")) * SLOTS_PER_DAY;
        let end = crate::time::day_num(&crate::time::month_start(&format!("{m}-01"), 1)) * SLOTS_PER_DAY;
        let nm = |i: &u32| J::from(&self.names.v[*i as usize]);
        let rows = |v: Vec<J>| J::Arr(v);
        obj! {
            "drops": rows(self.drops.range((first, 0)..(end, 0)).map(|((s, r), n)| J::Arr(vec![J::from(*s), nm(r), J::from(*n)])).collect()),
            "agents": rows(self.hits.range((first, 0, 0, 0)..(end, 0, 0, 0)).map(|((s, a, k, key), n)| J::Arr(vec![J::from(*s), nm(a), J::from(*k as i64), nm(key), J::from(*n)])).collect()),
            "visitors": rows(self.seen.range((first / SLOTS_PER_DAY, 0, 0)..(end / SLOTS_PER_DAY, 0, 0)).map(|((d, a, h), s)| J::Arr(vec![J::from(*s), J::from(*d), nm(a), J::from(format!("{h:016x}"))])).collect()),
        }
        .to_string()
    }
    fn load_month(&mut self, t: &J) {
        for (k, f) in [(kind::DROP, "drops"), (kind::AGENT, "agents"), (kind::AGENT_VISITOR, "visitors")] {
            for r in t.list(f) {
                self.apply(k, r.to_string().as_bytes());
            }
        }
    }
    /// keeps the newest 400 days (counted from the newest row)
    fn sweep(&mut self) {
        let Some(newest) = self.drops.keys().map(|k| k.0).chain(self.hits.keys().map(|k| k.0)).max() else { return };
        let cut = newest - KEEP_DAYS * SLOTS_PER_DAY;
        let old: BTreeSet<String> = self.drops.keys().map(|k| k.0).chain(self.hits.keys().map(|k| k.0)).chain(self.seen.values().copied()).take_while(|s| *s < cut).map(slot_month).collect();
        if old.is_empty() {
            return;
        }
        self.dirty.extend(old);
        self.drops.retain(|k, _| k.0 >= cut);
        self.hits.retain(|k, _| k.0 >= cut);
        self.seen.retain(|_, s| *s >= cut);
    }

    pub fn title(&self, path: &str) -> Option<&String> {
        self.titles.get(path)
    }
    /// dropped hits by reason in slots [a, b)
    pub fn dropped(&self, a: i64, b: i64) -> Vec<(&str, i64)> {
        let mut m: BTreeMap<u32, i64> = BTreeMap::new();
        self.drops.range((a, 0)..(b.max(a), 0)).for_each(|(k, n)| *m.entry(k.1).or_default() += n);
        m.into_iter().map(|(r, n)| (&self.names.v[r as usize][..], n)).collect()
    }
    /// (agent, page hits, events) in slots [a, b), of one stored path or all
    pub fn agent_hits(&self, a: i64, b: i64, path: Option<&str>) -> Vec<(&str, i64, i64)> {
        let only = path.map(|p| self.names.m.get(p));
        let mut m: BTreeMap<u32, (i64, i64)> = BTreeMap::new();
        for ((_, ag, k, key), n) in self.hits.range((a, 0, 0, 0)..(b.max(a), 0, 0, 0)) {
            if only.is_some_and(|p| *k != 0 || p != Some(key)) {
                continue;
            }
            let e = m.entry(*ag).or_default();
            *(if *k == 0 { &mut e.0 } else { &mut e.1 }) += n;
        }
        m.into_iter().map(|(a, (h, e))| (&self.names.v[a as usize][..], h, e)).collect()
    }
    /// distinct visitors per agent whose first hit of the day is in slots [a, b)
    pub fn agent_visitors(&self, a: i64, b: i64) -> HashMap<&str, i64> {
        let mut m = HashMap::new();
        let days = (a.div_euclid(SLOTS_PER_DAY), 0, 0)..(b.max(a).div_euclid(SLOTS_PER_DAY) + 1, 0, 0);
        for ((_, ag, _), s) in self.seen.range(days) {
            if (a..b).contains(s) {
                *m.entry(&self.names.v[*ag as usize][..]).or_default() += 1;
            }
        }
        m
    }
    /// (path or event name, hits, agents) in slots [a, b)
    pub fn agent_keys(&self, a: i64, b: i64, k: u8, agent: Option<&str>, path: Option<&str>) -> Vec<(&str, i64, usize)> {
        let (ag, only) = (agent.map(|x| self.names.m.get(x)), path.map(|x| self.names.m.get(x)));
        let mut m: BTreeMap<u32, (i64, HashSet<u32>)> = BTreeMap::new();
        for ((_, g, kk, key), n) in self.hits.range((a, 0, 0, 0)..(b.max(a), 0, 0, 0)) {
            if *kk == k && ag.is_none_or(|x| x == Some(g)) && only.is_none_or(|x| x == Some(key)) {
                let e = m.entry(*key).or_default();
                e.0 += n;
                e.1.insert(*g);
            }
        }
        m.into_iter().map(|(k, (n, g))| (&self.names.v[k as usize][..], n, g.len())).collect()
    }
}

/// answers "is it on the disk" for everybody whose records went into one write
#[derive(Default)]
struct Ticket {
    done: Mutex<Option<bool>>,
    cv: Condvar,
}
#[derive(Default)]
struct Queue {
    recs: Vec<(u8, Vec<u8>)>,
    drops: HashMap<(i64, String), i64>,
    hits: HashMap<(i64, String, u8, String), i64>,
    seen: HashSet<(i64, i64, String, u64)>,
    ticket: Arc<Ticket>,
    /// somebody waits for the write
    wait: bool,
}
impl Queue {
    /// a page's title, if it is not the stored one or the one on its way
    fn title(&mut self, side: &mut Side, t: Option<(&str, &str)>) {
        if let Some((path, title)) = t.filter(|(p, t)| side.coming.get(*p).or(side.titles.get(*p)).map(|x| &x[..]) != Some(*t)) {
            side.coming.insert(path.into(), title.into());
            self.recs.push((kind::TITLE, J::from(vec![path, title]).to_string().into_bytes()));
        }
    }
    fn is_empty(&self) -> bool {
        self.recs.is_empty() && self.drops.is_empty() && self.hits.is_empty() && self.seen.is_empty()
    }
    fn records(&mut self) -> Vec<(u8, Vec<u8>)> {
        let mut v = std::mem::take(&mut self.recs);
        let row = |k: u8, j: Vec<J>| (k, J::Arr(j).to_string().into_bytes());
        v.extend(self.drops.drain().map(|((s, r), n)| row(kind::DROP, vec![s.into(), r.into(), n.into()])));
        v.extend(self.hits.drain().map(|((s, a, k, key), n)| row(kind::AGENT, vec![s.into(), a.into(), (k as i64).into(), key.into(), n.into()])));
        v.extend(self.seen.drain().map(|(s, d, a, h)| row(kind::AGENT_VISITOR, vec![s.into(), d.into(), a.into(), format!("{h:016x}").into()])));
        v
    }
}

/// An event record of the log's tail.
#[derive(Debug)]
pub struct Ev {
    pub id: i64,
    pub day: i64,
    pub data: Vec<u8>,
}

#[derive(Clone, Default)]
struct Manifest {
    /// the last log record the tables below contain
    log_pos: i64,
    /// events ever folded into segments
    events: i64,
    next_seq: i64,
    days: BTreeMap<String, String>,
    side: BTreeMap<String, String>,
    titles: Option<String>,
}

struct Inner {
    q: Queue,
    q_since: Instant,
    man: Manifest,
    rows: BTreeMap<i64, Arc<DayRow>>,
    tail: Vec<Arc<Ev>>,
    /// all records of the tail, events or not, and when the first came
    pending: usize,
    pending_since: i64,
    last_id: i64,
    side: Side,
    stop: bool,
}
impl Inner {
    /// records that are on the disk now
    fn apply(&mut self, recs: Vec<Rec>) {
        for r in recs {
            if self.pending == 0 {
                self.pending_since = now_us();
            }
            self.pending += 1;
            self.last_id = r.id;
            if r.kind != kind::EVENT {
                self.side.apply(r.kind, &r.data);
            } else if let Ok(e) = hbcore::event::decode(&r.data) {
                self.tail.push(Arc::new(Ev { id: r.id, day: e.ts.div_euclid(DAY_US), data: r.data }));
            } else {
                eprintln!("record {} of the log is not an event this program can read; left out", r.id);
            }
        }
    }
}

pub struct Site {
    pub host: String,
    pub dir: PathBuf,
    log: Mutex<Log>,
    inner: Mutex<Inner>,
    wake: Condvar,
    /// one compaction step at a time
    step: Mutex<()>,
    /// tests: no compaction by itself
    pub paused: std::sync::atomic::AtomicBool,
    /// days that may need a merge or a seal
    work: Mutex<BTreeSet<i64>>,
    trash: Mutex<Vec<(PathBuf, Instant)>>,
    salts: Mutex<HashMap<i64, String>>,
    pub notes: Mutex<crate::notes::Notes>,
    pub blocks: Mutex<crate::serve::Blocks>,
}

/// one consistent view: the days' segments and the events after them
pub struct Snap {
    pub rows: Vec<Arc<DayRow>>,
    pub tail: Vec<Arc<Ev>>,
    pub log_pos: i64,
}

/// "humble-manifest 1 <sha-256 of the rest>\n" + JSON
fn seal_manifest(m: &Manifest) -> Vec<u8> {
    let map = |m: &BTreeMap<String, String>| J::Obj(m.iter().map(|(k, v)| (k.clone(), J::from(v))).collect());
    let j = obj! {"log_pos": m.log_pos, "events": m.events, "next_seq": m.next_seq, "days": map(&m.days), "side": map(&m.side), "titles": m.titles.clone()}.to_string();
    format!("humble-manifest 1 {}\n{j}\n", hex(&sha256(format!("{j}\n").as_bytes()))).into_bytes()
}
fn read_manifest(b: &[u8]) -> Result<Manifest, String> {
    let s = std::str::from_utf8(b).map_err(|_| "not text")?;
    let (head, rest) = s.split_once('\n').ok_or("cut short")?;
    let h: Vec<&str> = head.split(' ').collect();
    if h.len() != 3 || h[0] != "humble-manifest" {
        return Err("not a manifest".into());
    }
    if h[1] != "1" {
        return Err(format!("format {} is newer than this program: use the version that wrote it", h[1]));
    }
    if hex(&sha256(rest.as_bytes())) != h[2] {
        return Err("the checksum does not match".into());
    }
    let j = J::parse(rest.as_bytes())?;
    let map = |k: &str| match j.get(k) {
        Some(J::Obj(o)) => o.iter().map(|(k, v)| (k.clone(), v.str().unwrap_or("").to_string())).collect(),
        _ => BTreeMap::new(),
    };
    Ok(Manifest { log_pos: j.i("log_pos"), events: j.i("events"), next_seq: j.i("next_seq"), days: map("days"), side: map("side"), titles: j.get("titles").and_then(J::str).map(String::from) })
}
/// a manifest's log position and the files it names (paths under the site's directory), its tables read for their segments
pub fn referenced(dir: &Path, manifest: &[u8]) -> Result<(i64, Vec<String>), String> {
    let m = read_manifest(manifest)?;
    let mut out: Vec<String> = m.side.values().chain(&m.titles).map(|h| format!("tab/{h}")).collect();
    for h in m.days.values() {
        for r in load_days(&dir.join("tab").join(h))? {
            out.extend(r.segs.iter().map(|g| format!("seg/{}", g.k)));
        }
        out.push(format!("tab/{h}"));
    }
    Ok((m.log_pos, out))
}

fn hash_name(pre: &str, b: &[u8]) -> String {
    format!("{pre}-{}", hex(&sha256(b)[..16]))
}
/// a file named by its content, checked against its name
fn read_checked(p: &Path) -> Result<Vec<u8>, String> {
    let b = fs::read(p).map_err(|e| format!("{}: {e}. Restore a backup.", p.display()))?;
    let want = p.file_name().and_then(|n| n.to_str()).and_then(|n| n.rsplit('-').next()).unwrap_or("");
    if hex(&sha256(&b)[..16]) != want {
        return Err(format!("{}: damaged (the content does not match its name). Restore a backup.", p.display()));
    }
    Ok(b)
}
fn load_days(p: &Path) -> Result<Vec<DayRow>, String> {
    let j = J::parse(&read_checked(p)?)?;
    Ok(j.list("days").iter().map(|d| DayRow { day: d.i("day"), segs: d.list("segs").iter().map(|g| Seg::of(g, g.s("k").into(), g.i("seq"), g.b("rollup_only"))).collect() }).collect())
}

/// what one step changes
#[derive(Default)]
struct Change {
    rows: Vec<DayRow>,
    /// files written for `rows`: (name in seg/, bytes)
    segs: Vec<(String, Vec<u8>)>,
    /// L0 only: the log position the new tables reach, events folded, month tables and titles
    fold: Option<Fold>,
}
impl Change {
    /// takes over the core's new files
    fn segments(&mut self, day: i64, js: Vec<J>, bufs: Vec<Vec<u8>>, seq: i64, rollup_only: bool) -> Vec<Seg> {
        js.iter().zip(bufs).map(|(j, b)| {
            let k = hash_name(&crate::time::iso_day(day), &b);
            let g = Seg::of(j, k.clone(), seq, rollup_only);
            self.segs.push((k, b));
            g
        }).collect()
    }
}
struct Fold {
    pos: i64,
    events: i64,
    next_seq: i64,
    side: Vec<(String, String)>,
    titles: Option<String>,
}

impl Site {
    /// Opens (or creates) the site's directory and starts its writer thread.
    pub fn open(dir: &Path, host: &str, accept: bool) -> Result<Arc<Site>, String> {
        let io = |e: std::io::Error| format!("{}: {e}", dir.display());
        for d in ["log", "seg", "tab", "salt"] {
            files::make_dir(&dir.join(d)).map_err(io)?;
        }
        let mp = dir.join("manifest");
        let (log_dir, seg_dir, tab_dir) = (dir.join("log"), dir.join("seg"), dir.join("tab"));
        let man = match fs::read(&mp) {
            Ok(b) => read_manifest(&b).map_err(|e| format!("{}: {e}. Restore a backup.", mp.display()))?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                // a new site; with data beside it, the manifest was lost and starting over would hide the data
                let logs = crate::log::list(&log_dir).map_err(io)?;
                let some = |d: &Path| fs::read_dir(d).is_ok_and(|mut r| r.next().is_some());
                let stored = logs.iter().any(|(id, p)| *id != 1 || fs::metadata(p).map_or(true, |m| m.len() > 13));
                if some(&seg_dir) || stored {
                    return Err(format!("{}: missing, but there is data beside it. Restore a backup.", mp.display()));
                }
                Log::create(&log_dir, 1).map_err(io)?;
                files::replace(&mp, &seal_manifest(&Manifest::default())).map_err(io)?;
                Manifest::default()
            }
            Err(e) => return Err(io(e)),
        };
        let mut rows = BTreeMap::new();
        for h in man.days.values() {
            rows.extend(load_days(&tab_dir.join(h))?.into_iter().map(|r| (r.day, Arc::new(r))));
        }
        for g in rows.values().flat_map(|r| &r.segs) {
            let p = seg_dir.join(&g.k);
            let len = fs::metadata(&p).map_err(|e| format!("{}: {e}. Restore a backup.", p.display()))?.len();
            if len != g.len {
                return Err(format!("{}: {len} bytes instead of {}. Restore a backup.", p.display(), g.len));
            }
        }
        let mut side = Side::default();
        for h in man.side.values() {
            side.load_month(&J::parse(&read_checked(&tab_dir.join(h))?)?);
        }
        if let Some(h) = &man.titles {
            let t = J::parse(&read_checked(&tab_dir.join(h))?)?;
            side.titles = t.list("titles").iter().filter_map(|x| Some((x.arr()?.first()?.str()?.into(), x.arr()?.get(1)?.str()?.into()))).collect();
            side.titles_ver = t.i("ver");
        }
        side.dirty.clear();
        let (log, recs) = Log::open(&log_dir, man.log_pos, accept)?;
        let notes = crate::notes::Notes::open(&dir.join("notes.json"))?;
        let work = rows.keys().copied().collect();
        let mut inner = Inner { q: Queue::default(), q_since: Instant::now(), man, rows, tail: vec![], pending: 0, pending_since: 0, last_id: 0, side, stop: false };
        inner.apply(recs);
        let s = Arc::new(Site {
            host: host.into(), dir: dir.into(), log: Mutex::new(log), inner: Mutex::new(inner), wake: Condvar::new(), step: Mutex::new(()), paused: false.into(), work: Mutex::new(work),
            trash: Mutex::new(vec![]), salts: Mutex::new(HashMap::new()), notes: Mutex::new(notes), blocks: Mutex::new(Default::default()),
        });
        s.collect_garbage().map_err(io)?;
        let w = s.clone();
        std::thread::Builder::new().name("writer".into()).stack_size(256 << 10).spawn(move || w.writer()).map_err(io)?;
        Ok(s)
    }

    /// files no manifest names: left by a crash between writing them and the manifest
    fn collect_garbage(&self) -> std::io::Result<()> {
        let i = self.inner.lock().unwrap();
        let live: HashSet<&str> = i.rows.values().flat_map(|r| &r.segs).map(|g| &g.k[..]).chain(i.man.days.values().chain(i.man.side.values()).chain(&i.man.titles).map(|h| &h[..])).collect();
        for d in ["seg", "tab"] {
            for e in fs::read_dir(self.dir.join(d))? {
                let e = e?;
                if !live.contains(e.file_name().to_str().unwrap_or("")) {
                    files::remove(&e.path())?;
                }
            }
        }
        Log::trim(&self.dir.join("log"), i.man.log_pos)
    }

    // ------------------------------------------------------------------------------------------ writing

    /// The only thread that appends to the log: takes everything queued, writes it with one fsync, tells the waiters.
    fn writer(&self) {
        loop {
            let mut i = self.inner.lock().unwrap();
            loop {
                if i.stop && i.q.is_empty() {
                    return;
                }
                if i.q.wait || (i.stop && !i.q.is_empty()) {
                    break;
                }
                if i.q.is_empty() {
                    i = self.wake.wait(i).unwrap();
                } else {
                    let left = DROPS_EVERY.saturating_sub(i.q_since.elapsed());
                    if left.is_zero() {
                        break;
                    }
                    i = self.wake.wait_timeout(i, left).unwrap().0;
                }
            }
            drop(i);
            self.flush();
        }
    }
    fn flush(&self) {
        let mut log = self.log.lock().unwrap();
        let mut q = std::mem::take(&mut self.inner.lock().unwrap().q);
        let recs = q.records();
        let first = log.last_id + 1;
        let r = if recs.is_empty() { Ok(()) } else { log.append(&recs.iter().map(|(k, d)| (*k, &d[..])).collect::<Vec<_>>()) };
        let ok = r.is_ok();
        match r {
            Ok(()) => self.inner.lock().unwrap().apply(recs.into_iter().enumerate().map(|(n, (kind, data))| Rec { id: first + n as i64, kind, data }).collect()),
            Err(e) => {
                self.inner.lock().unwrap().side.coming.clear();
                eprintln!("{}: {} records not stored: {e}", self.host, recs.len());
            }
        }
        *q.ticket.done.lock().unwrap() = Some(ok);
        q.ticket.cv.notify_all();
    }
    /// queues records; wait: returns once they are on the disk (false: they are not)
    fn submit(&self, wait: bool, f: impl FnOnce(&mut Queue, &mut Side)) -> bool {
        let t = {
            let i = &mut *self.inner.lock().unwrap();
            if i.q.is_empty() {
                i.q_since = Instant::now();
            }
            f(&mut i.q, &mut i.side);
            i.q.wait |= wait;
            i.q.ticket.clone()
        };
        self.wake.notify_one();
        if !wait {
            return true;
        }
        let mut d = t.done.lock().unwrap();
        while d.is_none() {
            d = t.cv.wait(d).unwrap();
        }
        d.unwrap()
    }
    /// everything queued so far is on the disk
    pub fn settle(&self) {
        if !self.inner.lock().unwrap().q.is_empty() {
            self.submit(true, |_, _| {});
        }
        drop(self.log.lock().unwrap()); // a write that has just taken the queue
    }
    pub fn poisoned(&self) -> bool {
        self.log.is_poisoned() || self.inner.is_poisoned() || self.step.is_poisoned() || self.work.is_poisoned() || self.trash.is_poisoned() || self.salts.is_poisoned() || self.notes.is_poisoned() || self.blocks.is_poisoned()
    }
    /// tests: what is where
    pub fn stats(&self) -> J {
        let i = self.inner.lock().unwrap();
        let segs = || i.rows.values().flat_map(|r| &r.segs);
        obj! {"folded": i.man.events, "stored": segs().filter(|g| !g.rollup_only).map(|g| g.n).sum::<i64>(), "tail": i.tail.len(), "pending": i.pending, "log_pos": i.man.log_pos, "last_id": i.last_id,
            "segments": segs().count(), "sealed": segs().filter(|g| g.sealed).count(), "rollups": segs().filter(|g| g.rollup_only).count()}
    }

    /// the salt of a UTC day, made and stored on first use
    pub fn salt(&self, day: i64) -> Res<String> {
        let mut m = self.salts.lock().unwrap();
        if let Some(s) = m.get(&day) {
            return Ok(s.clone());
        }
        let p = self.dir.join("salt").join(crate::time::iso_day(day));
        let s = match fs::read_to_string(&p) {
            Ok(s) if s.len() == 32 && s.bytes().all(|c| c.is_ascii_hexdigit()) => s,
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
            _ => {
                let s = hex(&files::random(16));
                files::replace(&p, s.as_bytes())?;
                s
            }
        };
        m.insert(day, s.clone());
        Ok(s)
    }
    pub fn drop_salts(&self, now: i64) {
        let cut = crate::time::iso_day(now.div_euclid(DAY_US) - SALT_DAYS);
        self.salts.lock().unwrap().retain(|d, _| crate::time::iso_day(*d) >= cut);
        for e in fs::read_dir(self.dir.join("salt")).into_iter().flatten().flatten() {
            if e.file_name().to_str().is_some_and(|n| n < &cut[..]) {
                if let Err(e) = files::wipe(&e.path()) {
                    eprintln!("{}: cannot delete an old salt: {e}", self.host);
                }
            }
        }
    }

    /// Stores one view or custom event. `facts`: the core's ingest request without the salt.
    pub fn ingest(&self, facts: &J, ts: i64, wait: bool) -> Res<bool> {
        let req = facts.clone().with("salt", self.salt(ts.div_euclid(DAY_US))?);
        let (j, mut bufs) = core::call(op::INGEST, &req, &[])?;
        let title = j.get("title").and_then(J::str).map(|t| (j.s("path"), t));
        Ok(self.submit(wait, |q, side| {
            q.recs.push((kind::EVENT, bufs.remove(0)));
            q.title(side, title);
        }))
    }
    /// Counts one hit of an AI agent; it never becomes an event.
    pub fn agent(&self, facts: &J, body: &J, agent: &str, ts: i64) -> Res<bool> {
        let event = body.get("n").and_then(J::str).filter(|n| !n.is_empty() && *n != "pageview");
        // the core reports the stored path only with a title
        let given = body.get("t").and_then(J::str).filter(|t| !t.trim().is_empty());
        let day = ts.div_euclid(DAY_US);
        let salt = self.salt(day)?;
        let mut req = facts.clone().with("ua", traffic::PARSE_UA).with("salt", &salt);
        if event.is_none() {
            req.set("body", body.clone().with("t", given.unwrap_or("-")).to_string());
        }
        let j = core::call(op::INGEST, &req, &[])?.0;
        let slot = ts.div_euclid(SLOT_US);
        let key = event.map_or(j.s("path"), |e| crate::js::cut16(e, 200)).to_string();
        // the visitor: the idea of the core's visitor id, cut to 64 bits
        let h = sha256(format!("{salt}|{}\0{}\0{}", j.s("site"), facts.s("ip"), facts.s("ua")).as_bytes());
        let h = u64::from_be_bytes(h[..8].try_into().unwrap());
        Ok(self.submit(true, |q, side| {
            *q.hits.entry((slot, agent.into(), event.is_some() as u8, key)).or_default() += 1;
            let known = side.names.m.get(agent).is_some_and(|a| side.seen.contains_key(&(day, *a, h)));
            if !known && !q.seen.iter().any(|x| (x.1, &x.2[..], x.3) == (day, agent, h)) {
                q.seen.insert((slot, day, agent.into(), h));
            }
            if event.is_none() {
                q.title(side, given.map(|_| (j.s("path"), j.s("title"))));
            }
        }))
    }
    /// Counts a dropped bot; written with the next event, or alone within a second.
    pub fn drop_hit(&self, ts: i64, reason: String) {
        self.submit(false, |q, _| *q.drops.entry((ts.div_euclid(SLOT_US), reason)).or_default() += 1);
    }

    // ------------------------------------------------------------------------------------------ reading

    pub fn snapshot(&self, d0: i64, d1: i64) -> Snap {
        let i = self.inner.lock().unwrap();
        Snap {
            rows: if d0 <= d1 { i.rows.range(d0..=d1).map(|r| r.1.clone()).collect() } else { vec![] },
            tail: i.tail.iter().filter(|e| (d0..=d1).contains(&e.day)).cloned().collect(),
            log_pos: i.man.log_pos,
        }
    }
    pub fn side<T>(&self, f: impl FnOnce(&Side) -> T) -> T {
        f(&self.inner.lock().unwrap().side)
    }
    /// was an event ever stored
    pub fn has_data(&self) -> bool {
        let i = self.inner.lock().unwrap();
        i.man.events > 0 || !i.tail.is_empty()
    }
    /// the time of the oldest stored event
    pub fn oldest(&self) -> Option<i64> {
        let i = self.inner.lock().unwrap();
        let seg = i.rows.values().flat_map(|r| &r.segs).filter(|g| !g.rollup_only).map(|g| g.tmin).min();
        let tail = i.tail.iter().filter_map(|e| hbcore::event::decode(&e.data).ok().map(|e| e.ts)).min();
        seg.into_iter().chain(tail).min()
    }
    /// byte ranges of a segment
    pub fn ranges(&self, k: &str, ranges: &[(u32, u32)]) -> Res<Vec<Vec<u8>>> {
        let p = self.dir.join("seg").join(k);
        let f = File::open(&p).map_err(|e| E::Internal(format!("{}: {e}", p.display())))?;
        ranges.iter().map(|(off, len)| {
            let mut b = vec![0; *len as usize];
            f.read_exact_at(&mut b, *off as u64)?;
            Ok(b)
        }).collect()
    }
    /// a whole segment, checked against its name
    pub fn segment(&self, k: &str) -> Res<Vec<u8>> {
        read_checked(&self.dir.join("seg").join(k)).map_err(E::Internal)
    }

    // ------------------------------------------------------------------------------------------ compaction

    /// One step if something is due. Returns what it did: (name, events).
    pub fn tick(&self, now: i64, force: bool) -> Res<Option<(&'static str, i64)>> {
        let _one = self.step.lock().unwrap();
        self.empty_trash();
        let due = {
            let i = self.inner.lock().unwrap();
            i.pending > 0 && (force || i.pending >= PART_EVENTS || now - i.pending_since >= PART_AGE_US)
        };
        if due {
            return self.fold(now).map(|n| Some(("l0", n)));
        }
        let work: Vec<i64> = self.work.lock().unwrap().iter().copied().collect();
        for day in work {
            let (row, open) = {
                let i = self.inner.lock().unwrap();
                (i.rows.get(&day).cloned(), i.tail.iter().any(|e| e.day == day))
            };
            let closed = now >= (day + 1) * DAY_US + 60_000_000 && !open;
            match row.and_then(|r| crate::engine::plan_day(&r, closed).map(|a| (r, a))) {
                Some((row, act)) => return self.act(&row, act).map(Some),
                None if closed => drop(self.work.lock().unwrap().remove(&day)),
                None => {}
            }
        }
        Ok(None)
    }

    /// L0: the log's tail becomes one or more small segments per day, the counters become tables.
    fn fold(&self, now: i64) -> Res<i64> {
        let (tail, mut fold, dirty) = {
            let mut log = self.log.lock().unwrap();
            log.rotate()?;
            let mut i = self.inner.lock().unwrap();
            i.side.sweep();
            let dirty = (std::mem::take(&mut i.side.dirty), std::mem::take(&mut i.side.titles_dirty));
            let side = dirty.0.iter().map(|m| (m.clone(), i.side.month(m))).collect();
            let titles = dirty.1.then(|| {
                let mut t: Vec<(&String, &String)> = i.side.titles.iter().collect();
                t.sort();
                obj! {"ver": i.side.titles_ver, "titles": t.into_iter().map(|(p, t)| J::Arr(vec![p.into(), t.into()])).collect::<Vec<_>>()}.to_string()
            });
            (i.tail.clone(), Fold { pos: log.last_id, events: i.tail.len() as i64, next_seq: i.man.next_seq, side, titles }, dirty)
        };
        let events = fold.events;
        let r = (|| {
            let mut by: BTreeMap<i64, Vec<&Arc<Ev>>> = BTreeMap::new();
            tail.iter().for_each(|e| by.entry(e.day).or_default().push(e));
            let mut c = Change::default();
            for (day, evs) in by {
                let mut row = self.inner.lock().unwrap().rows.get(&day).map_or(DayRow { day, segs: vec![] }, |r| (**r).clone());
                for part in evs.chunks(MAX_PART) {
                    let framed = core::frame(part.iter().map(|e| &e.data[..]));
                    let (j, bufs) = core::call(op::PART, &obj! {"site": &self.host, "day": day, "codec": 1}, &[&framed])?;
                    let mut s = c.segments(day, vec![j], bufs, fold.next_seq, false);
                    row.segs.append(&mut s);
                    fold.next_seq += 1;
                }
                c.rows.push(row);
            }
            c.fold = Some(fold);
            self.commit(c)
        })();
        if r.is_err() {
            let mut i = self.inner.lock().unwrap();
            i.side.dirty.extend(dirty.0);
            i.side.titles_dirty |= dirty.1;
            i.pending_since = now;
        }
        r?;
        if let Err(e) = Log::trim(&self.dir.join("log"), self.inner.lock().unwrap().man.log_pos) {
            eprintln!("{}: old log files stay for now: {e}", self.host);
        }
        Ok(events)
    }

    /// One merge, split, seal or day rollup.
    fn act(&self, row: &DayRow, a: crate::engine::Action) -> Res<(&'static str, i64)> {
        let day = row.day;
        let mut bufs = Vec::new();
        for g in &a.inputs {
            if a.kind == "rollup" {
                // only each shard's meta and rollup chunks; they lead the file
                let b = self.segment(&g.k)?;
                bufs.extend((0..crate::serve::rollup_prefix()).map(|p| b[g.offs[p] as usize..g.offs[p + 1] as usize].to_vec()));
            } else {
                bufs.push(self.segment(&g.k)?);
            }
        }
        let refs: Vec<&[u8]> = bufs.iter().map(|b| &b[..]).collect();
        let level = a.inputs.iter().map(|g| g.level).max().unwrap_or(0) + (a.kind != "split") as i64;
        let req = obj! {"site": &self.host, "day": day, "codec": 1};
        let (j, out) = if a.kind == "rollup" {
            core::call(op::DAY_ROLLUP, &req, &refs)?
        } else {
            let ranges = J::Arr(a.ranges.iter().map(|(lo, hi)| J::from(vec![*lo, *hi])).collect());
            core::call(op::MERGE, &req.with("level", level).with("seal", a.kind == "seal").with("ranges", ranges), &refs)?
        };
        let seq = a.inputs.iter().map(|g| g.seq).min().unwrap_or(0);
        let mut c = Change::default();
        let new = c.segments(day, j.list("segs").to_vec(), out, seq, a.kind == "rollup");
        let (before, after): (i64, i64) = (a.inputs.iter().map(|g| g.n).sum(), new.iter().map(|g| g.n).sum());
        if before != after {
            return Err(E::Internal(format!("{} of day {day} lost events: {before} in, {after} out; nothing was changed", a.kind)));
        }
        let gone = |g: &Seg| if a.kind == "rollup" { g.rollup_only } else { a.inputs.iter().any(|x| x.k == g.k) };
        let mut segs: Vec<Seg> = row.segs.iter().filter(|g| !gone(g)).cloned().collect();
        segs.extend(new);
        segs.sort_by_key(|g| (g.seq, g.lo));
        c.rows.push(DayRow { day, segs });
        self.commit(c)?;
        Ok((a.kind, before))
    }

    /// Called with the step lock held. A step that failed leaves no files behind: on a full disk they would pile up.
    fn commit(&self, c: Change) -> Res<()> {
        let segs: Vec<PathBuf> = c.segs.iter().map(|s| self.dir.join("seg").join(&s.0)).collect();
        let r = self.commit_all(c);
        // after a failed manifest the one on the disk may still be the new one: then its files stay
        if r.is_err() && fs::read(self.dir.join("manifest")).is_ok_and(|b| b == seal_manifest(&self.inner.lock().unwrap().man)) {
            let i = self.inner.lock().unwrap();
            for p in segs {
                if !i.rows.values().flat_map(|r| &r.segs).any(|g| p.ends_with(&g.k)) {
                    let _ = files::remove(&p);
                }
            }
        }
        r
    }
    /// New files, then the manifest that names them, then the memory.
    fn commit_all(&self, c: Change) -> Res<()> {
        let (seg_dir, tab_dir) = (self.dir.join("seg"), self.dir.join("tab"));
        for (k, b) in &c.segs {
            files::write_new(&seg_dir.join(k), b)?;
        }
        if !c.segs.is_empty() {
            files::sync_dir(&seg_dir)?;
        }
        let mut man = self.inner.lock().unwrap().man.clone();
        let mut old: Vec<PathBuf> = Vec::new();
        let mut tabs = 0;
        let mut table = |pre: &str, text: &str| -> Res<String> {
            let name = hash_name(pre, text.as_bytes());
            files::write_new(&tab_dir.join(&name), text.as_bytes())?;
            tabs += 1;
            Ok(name)
        };
        let new: BTreeMap<i64, Arc<DayRow>> = c.rows.into_iter().map(|r| (r.day, Arc::new(r))).collect();
        for m in new.keys().map(|d| month_of(*d)).collect::<BTreeSet<_>>() {
            let days: Vec<J> = {
                let i = self.inner.lock().unwrap();
                let mut all: BTreeMap<i64, &Arc<DayRow>> = i.rows.iter().map(|(d, r)| (*d, r)).filter(|(d, _)| month_of(*d) == m).collect();
                all.extend(new.iter().map(|(d, r)| (*d, r)).filter(|(d, _)| month_of(*d) == m));
                all.values().map(|r| obj! {"day": r.day, "segs": r.segs.iter().map(Seg::json).collect::<Vec<_>>()}).collect()
            };
            let h = table(&m, &obj! {"days": days}.to_string())?;
            old.extend(man.days.insert(m, h).map(|h| tab_dir.join(h)));
        }
        if let Some(f) = &c.fold {
            (man.log_pos, man.next_seq) = (f.pos, f.next_seq);
            man.events += f.events;
            for (m, text) in &f.side {
                let h = table(m, text)?;
                old.extend(man.side.insert(m.clone(), h).map(|h| tab_dir.join(h)));
            }
            if let Some(t) = &f.titles {
                let h = table("titles", t)?;
                old.extend(man.titles.replace(h).map(|h| tab_dir.join(h)));
            }
        }
        if tabs > 0 {
            files::sync_dir(&tab_dir)?;
        }
        files::replace(&self.dir.join("manifest"), &seal_manifest(&man))?;
        // ---- the new state counts from here
        let mut i = self.inner.lock().unwrap();
        for (d, r) in new {
            if let Some(o) = i.rows.insert(d, r) {
                old.extend(o.segs.iter().map(|g| seg_dir.join(&g.k)));
            }
            self.work.lock().unwrap().insert(d);
        }
        i.man = man;
        if let Some(f) = c.fold {
            i.tail.retain(|e| e.id > f.pos);
            i.pending = (i.last_id - f.pos).max(0) as usize;
            i.pending_since = now_us();
        }
        let t = Instant::now();
        self.trash.lock().unwrap().extend(old.into_iter().map(|p| (p, t)));
        Ok(())
    }

    fn empty_trash(&self) {
        let mut t = self.trash.lock().unwrap();
        if t.first().is_none_or(|x| x.1.elapsed() < GRACE) {
            return;
        }
        let i = self.inner.lock().unwrap();
        let live: HashSet<&str> = i.rows.values().flat_map(|r| &r.segs).map(|g| &g.k[..]).chain(i.man.days.values().chain(i.man.side.values()).chain(&i.man.titles).map(|h| &h[..])).collect();
        t.retain(|(p, since)| {
            if since.elapsed() < GRACE {
                return true;
            }
            if !live.contains(p.file_name().and_then(|n| n.to_str()).unwrap_or("")) {
                let _ = files::remove(p);
            }
            false
        });
    }
}

/// the log is turned into segments after this many records, or this long after the first one
const PART_EVENTS: usize = 2000;
const PART_AGE_US: i64 = 15 * 60_000_000;
/// the most events of one L0 segment
const MAX_PART: usize = 8000;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testdir;

    const T: i64 = 1_794_564_420_000_000;
    fn hit(s: &Site, n: i64) -> bool {
        let body = obj! {"d": "a.test", "u": format!("https://a.test/{n}"), "s": "desktop"}.to_string();
        s.ingest(&obj! {"body": body, "ua": traffic::PARSE_UA, "ip": format!("10.0.0.{n}"), "country": "DE", "city": "", "ts": T + n, "sites": crate::js::strs(&["a.test"]), "keep": J::Arr(vec![])}, T + n, true).unwrap()
    }
    fn close(s: Arc<Site>) {
        s.inner.lock().unwrap().stop = true;
        s.wake.notify_all();
    }
    fn copy(from: &Path, to: &Path) {
        fs::create_dir_all(to).unwrap();
        for e in fs::read_dir(from).unwrap().flatten() {
            if e.path().is_dir() { copy(&e.path(), &to.join(e.file_name())) } else { fs::copy(e.path(), to.join(e.file_name())).map(|_| ()).unwrap() }
        }
    }
    fn events(s: &Site) -> i64 {
        let i = s.stats();
        i.i("stored") + i.i("tail")
    }
    /// A site whose log is cut at any byte of its last records opens with every whole record, and older data is untouched.
    #[test]
    fn log_cut_at_every_byte_of_its_last_records() {
        let (d, w) = (testdir("site-cut"), testdir("site-cut-work"));
        let s = Site::open(&d, "a.test", false).unwrap();
        (0..5).for_each(|n| assert!(hit(&s, n)));
        assert_eq!(s.tick(T, true).unwrap(), Some(("l0", 5)));
        let mut ends = vec![];
        let log = crate::log::list(&d.join("log")).unwrap().pop().unwrap().1;
        for n in 5..9 {
            ends.push(fs::metadata(&log).unwrap().len());
            assert!(hit(&s, n));
        }
        close(s);
        let all = fs::metadata(&log).unwrap().len();
        for cut in ends[0]..=all {
            let _ = fs::remove_dir_all(&w);
            copy(&d, &w);
            File::options().write(true).open(w.join("log").join(log.file_name().unwrap())).unwrap().set_len(cut).unwrap();
            let s = Site::open(&w, "a.test", false).unwrap();
            let whole = 5 + ends[1..].iter().chain([&all]).filter(|e| **e <= cut).count() as i64;
            assert_eq!(events(&s), whole, "cut at {cut}");
            assert!(hit(&s, 100));
            s.tick(T, true).unwrap();
            assert_eq!(events(&s), whole + 1);
            close(s);
        }
    }
    /// Damage of anything but the end of the log is an error that names the file.
    #[test]
    fn damage_is_refused() {
        let (d, w) = (testdir("site-bad"), testdir("site-bad-work"));
        let s = Site::open(&d, "a.test", false).unwrap();
        (0..5).for_each(|n| assert!(hit(&s, n)));
        s.tick(T, true).unwrap();
        close(s);
        let name = |sub: &str| fs::read_dir(d.join(sub)).unwrap().flatten().next().unwrap().file_name().into_string().unwrap();
        for f in ["manifest".to_string(), format!("seg/{}", name("seg")), format!("tab/{}", name("tab"))] {
            for gone in [true, false] {
                let _ = fs::remove_dir_all(&w);
                copy(&d, &w);
                let p = w.join(&f);
                if gone { fs::remove_file(&p).unwrap() } else { fs::write(&p, &fs::read(&p).unwrap()[1..]).unwrap() }
                let e = Site::open(&w, "a.test", false).err().unwrap_or_else(|| panic!("{f} accepted"));
                assert!(e.contains(&f) && e.contains("backup"), "{e}");
            }
        }
    }
    #[test]
    fn salts_go_and_are_not_in_the_backup() {
        let d = testdir("salt");
        let s = Site::open(&d.join("sites/a.test"), "a.test", false).unwrap();
        hit(&s, 1);
        let day = T.div_euclid(DAY_US);
        let salt = s.salt(day).unwrap();
        crate::backup::run(&d, &d.join("b.tar")).unwrap();
        let tar = fs::read(d.join("b.tar")).unwrap();
        assert!(!tar.windows(32).any(|w| w == salt.as_bytes()) && !tar.windows(5).any(|w| w == b"/salt"));
        s.drop_salts(T + DAY_US);
        assert_eq!(s.salt(day).unwrap(), salt);
        s.drop_salts(T + 4 * DAY_US);
        assert!(fs::read_dir(d.join("sites/a.test/salt")).unwrap().next().is_none());
        assert_ne!(s.salt(day).unwrap(), salt);
        close(s);
    }
}
