//! The store (Go: store.go and the store methods of query.go, scan.go and index.go).

use crate::error::{Error, Result};
use crate::event::*;
use crate::fs::{failpoint, join, os_fs, write_file_atomic, FsRef};
use crate::index::{build_index, user_sources, view_sig, DenseIndex, IdSource, INDEX_BUDGET, MAX_ADHOC_DAYS};
use crate::log::{compress_sealed, gc_segment, list_segments, read_segment, recover_log, scan_frames, scrub_sealed, AppendReq, WalHandle, SEG_HEADER_SIZE};
use crate::mem::{next_view_id, MemDay, MergedView};
use crate::part::{crc, encode_part, open_part, DictCache, Part, PART_VERSION};
use crate::query::*;
use crate::rebuild::{hex_site, route_log, DayRouter, SiteDay};
use crate::scan::{merge_partials, scan_view, Partial};
use crate::stitch::{build_stitch, Stitch};
use crate::view::View;
use parking_lot::{Mutex, RwLock};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock, Weak};

#[derive(Clone, Default)]
pub struct Options {
    pub fs: Option<FsRef>,
    pub segment_bytes: i64,
    pub cache_bytes: usize,
    pub auto_compact_rows: usize,
    pub scrub_on_open: bool,
    pub no_compress_log: bool,
    pub no_upgrade: bool,
}

/// An immutable set of parts. Readers keep the Arcs of files compaction already replaced.
#[derive(Default)]
pub struct Snapshot {
    pub parts: HashMap<String, HashMap<i64, Arc<Part>>>,
}

struct TailDay {
    id: u64,
    m: MemDay,
}

struct Inner {
    snap: Arc<Snapshot>,
    tail: HashMap<SiteDay, TailDay>,
    tail_rows: usize,
    durable: u64,
    watermark: u64,
    gen: u64,
    tombs: Vec<Tombstone>,
    closed: bool,
}

struct ViewEnt {
    base: Option<u64>,
    n: usize,
    mem: u64,
    view: View,
}

#[derive(Default)]
struct ViewCache {
    views: HashMap<SiteDay, ViewEnt>,
    stitches: HashMap<String, Arc<Stitch>>,
}

#[derive(Default)]
struct IdxCache {
    user: HashMap<String, Arc<DenseIndex>>,
    stbl: HashMap<String, Arc<DenseIndex>>,
}

pub struct Store {
    rebuilt_on_open: AtomicBool,
    scrub_err: Mutex<Option<Error>>,
    dir: String,
    fs: FsRef,
    opts: Options,
    cache: Arc<DictCache>,
    w: OnceLock<WalHandle>,
    compact_mu: Mutex<()>,
    mu: RwLock<Inner>,
    view_mu: Mutex<ViewCache>,
    idx_mu: Mutex<IdxCache>,
    compacting: AtomicBool,
    bg: Mutex<Vec<std::thread::JoinHandle<()>>>,
    me: Weak<Store>,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, Deserialize)]
pub struct ManifestPart {
    pub site: String,
    pub day: i64,
    pub file: String,
    pub rows: usize,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct Manifest {
    #[serde(default)]
    pub version: i64,
    #[serde(default, rename = "partVersion")]
    pub part_version: u32,
    #[serde(default)]
    pub watermark: u64,
    #[serde(default)]
    pub gen: u64,
    #[serde(default, deserialize_with = "null_vec")]
    pub parts: Vec<ManifestPart>,
    #[serde(default, deserialize_with = "null_vec")]
    pub tombstones: Vec<Tombstone>,
    #[serde(skip)]
    pub parts_null: bool,
}

pub const MANIFEST_VERSION: i64 = 1;

/// Go's json.Marshal of the manifest plus a CRC-32C: byte for byte, nil slices as null.
pub fn encode_manifest(m: &mut Manifest) -> Vec<u8> {
    use crate::json::write_string;
    m.parts.sort_by(|a, b| a.site.cmp(&b.site).then(a.day.cmp(&b.day)));
    let mut b = Vec::with_capacity(256 + 96 * m.parts.len());
    b.extend_from_slice(format!("{{\"version\":{},\"partVersion\":{},\"watermark\":{},\"gen\":{},\"parts\":", m.version, m.part_version, m.watermark, m.gen).as_bytes());
    if m.parts.is_empty() {
        b.extend_from_slice(b"null");
    } else {
        b.push(b'[');
        for (i, p) in m.parts.iter().enumerate() {
            if i > 0 {
                b.push(b',');
            }
            b.extend_from_slice(b"{\"site\":");
            write_string(&mut b, p.site.as_bytes());
            b.extend_from_slice(format!(",\"day\":{},\"file\":", p.day).as_bytes());
            write_string(&mut b, p.file.as_bytes());
            b.extend_from_slice(format!(",\"rows\":{}}}", p.rows).as_bytes());
        }
        b.push(b']');
    }
    b.extend_from_slice(b",\"tombstones\":");
    if m.tombstones.is_empty() {
        b.extend_from_slice(b"null");
    } else {
        b.push(b'[');
        for (i, t) in m.tombstones.iter().enumerate() {
            if i > 0 {
                b.push(b',');
            }
            b.extend_from_slice(format!("{{\"lsn\":{},\"site\":", t.lsn).as_bytes());
            write_string(&mut b, t.site.as_bytes());
            b.extend_from_slice(format!(",\"before\":{}}}", t.before).as_bytes());
        }
        b.push(b']');
    }
    b.push(b'}');
    let c = crc(&b);
    b.extend_from_slice(&c.to_le_bytes());
    b
}

pub fn decode_manifest(b: &[u8]) -> std::result::Result<Manifest, String> {
    if b.len() < 4 {
        return Err("manifest too short".into());
    }
    let body = &b[..b.len() - 4];
    if crc(body) != u32::from_le_bytes(b[b.len() - 4..].try_into().unwrap()) {
        return Err("manifest crc mismatch".into());
    }
    let mut m: Manifest = serde_json::from_slice(body).map_err(|e| e.to_string())?;
    if m.version != MANIFEST_VERSION {
        return Err(format!("unsupported manifest version {}", m.version));
    }
    m.parts_null = m.parts.is_empty();
    Ok(m)
}

#[derive(Clone, Debug, Default, serde::Serialize)]
#[serde(rename_all = "PascalCase")]
pub struct Stats {
    pub parts: usize,
    pub part_rows: usize,
    pub tail_rows: usize,
    pub watermark: u64,
    pub durable: u64,
    pub rebuilt_on_open: bool,
    pub torn_bytes: i64,
    pub torn_valid_frames: i64,
}

/// A log with no manifest larger than this is not replayed into the tail.
const REPLAY_TAIL_BYTES: u64 = 32 << 20;

fn log_bytes(fs: &FsRef, dir: &str) -> Result<u64> {
    let mut n = 0;
    for name in fs.read_dir(dir)? {
        n += fs.open(&join(dir, &name))?.size()?;
    }
    Ok(n)
}

pub fn scrub_log(fs: &FsRef, dir: &str, durable: u64) -> Result<()> {
    let segs = list_segments(&**fs, dir)?;
    for (i, sg) in segs.iter().enumerate() {
        if i < segs.len() - 1 {
            if let Err(e) = scrub_sealed(&**fs, dir, sg) {
                if !e.is_not_found() {
                    return Err(e);
                }
            }
            continue;
        }
        let data = match read_segment(&**fs, dir, sg) {
            Ok(d) => d,
            Err(e) if e.is_not_found() => return Ok(()),
            Err(e) => return Err(e),
        };
        if data.len() < SEG_HEADER_SIZE {
            return Ok(());
        }
        let mut last = sg.base.wrapping_sub(1);
        let _ = scan_frames(&data[SEG_HEADER_SIZE..], |r| {
            last = r.lsn;
            Ok(())
        });
        if sg.base <= durable && last < durable {
            return Err(Error::corrupt(format!("segment {} ends at LSN {last}, but {durable} is durable", sg.name)));
        }
    }
    Ok(())
}

fn parts_clone(p: &HashMap<String, HashMap<i64, Arc<Part>>>) -> HashMap<String, HashMap<i64, Arc<Part>>> {
    p.clone()
}

/// Rows of a tail day after the watermark, as a new MemDay.
fn rest_of(md: &MemDay, n: usize) -> MemDay {
    let mut rest = MemDay::new(&md.site, md.day);
    for i in n..md.len() {
        let ev = md.event(i);
        rest.add(md.lsn[i], &ev);
    }
    rest
}

impl Store {
    fn log_dir(&self) -> String {
        join(&self.dir, "log")
    }
    fn parts_dir(&self) -> String {
        join(&self.dir, "parts")
    }
    fn manifest_path(&self) -> String {
        join(&self.dir, "MANIFEST")
    }
    pub fn tmp_dir(&self) -> String {
        join(&self.dir, "tmp")
    }
    fn w(&self) -> &WalHandle {
        self.w.get().expect("wal")
    }

    /// Recovers the store. Derived state that is missing, damaged or unreadable is rebuilt from the
    /// log; damage to the log itself is an error (Corrupt).
    pub fn open(dir: &str, mut opts: Options) -> Result<Arc<Store>> {
        let fs = opts.fs.clone().unwrap_or_else(os_fs);
        opts.fs = Some(fs.clone());
        if opts.segment_bytes == 0 {
            opts.segment_bytes = 64 << 20;
        }
        if opts.cache_bytes == 0 {
            opts.cache_bytes = 16 << 20;
        }
        let s = Arc::new_cyclic(|me| Store {
            rebuilt_on_open: AtomicBool::new(false),
            scrub_err: Mutex::new(None),
            dir: dir.to_string(),
            fs: fs.clone(),
            cache: DictCache::new(opts.cache_bytes),
            opts: opts.clone(),
            w: OnceLock::new(),
            compact_mu: Mutex::new(()),
            mu: RwLock::new(Inner { snap: Arc::new(Snapshot::default()), tail: HashMap::new(), tail_rows: 0, durable: 0, watermark: 0, gen: 0, tombs: vec![], closed: false }),
            view_mu: Mutex::new(ViewCache::default()),
            idx_mu: Mutex::new(IdxCache::default()),
            compacting: AtomicBool::new(false),
            bg: Mutex::new(vec![]),
            me: me.clone(),
        });
        fs.mkdir_all(&s.parts_dir())?;
        fs.sync_dir(dir)?;
        let mut need_rebuild = false;
        let mut m: Option<Manifest> = None;
        let raw = fs.read_file(&s.manifest_path());
        if let Ok(raw) = &raw {
            match decode_manifest(raw) {
                Ok(x) => m = Some(x),
                Err(_) => need_rebuild = true, // derived state: never trust, never fail on it
            }
        }
        let m = match m {
            Some(m) => m,
            None => {
                if raw.is_ok() {
                    need_rebuild = true;
                }
                Manifest { version: MANIFEST_VERSION, part_version: PART_VERSION, parts_null: true, ..Default::default() }
            }
        };
        let mut parts: HashMap<String, HashMap<i64, Arc<Part>>> = HashMap::new();
        let mut older = false;
        for mp in &m.parts {
            match open_part(&*fs, &join(&s.parts_dir(), &mp.file), next_view_id(), s.cache.clone()) {
                Ok(p) if p.site == mp.site && p.day == mp.day && p.rows == mp.rows => {
                    if p.version < PART_VERSION {
                        older = true;
                    }
                    parts.entry(mp.site.clone()).or_default().insert(mp.day, Arc::new(p));
                }
                _ => need_rebuild = true,
            }
        }
        if older && !opts.no_upgrade {
            need_rebuild = true;
        }
        s.rebuilt_on_open.store(need_rebuild, Ordering::Relaxed);
        let mut replay_from = m.watermark;
        {
            let mut g = s.mu.write();
            g.watermark = m.watermark;
            g.gen = m.gen;
            g.tombs = m.tombstones.clone();
            if need_rebuild {
                // Forget all derived state: rebuild below works from the log alone.
                parts.clear();
                replay_from = 0;
                g.watermark = 0;
                g.tombs = vec![];
            }
            g.snap = Arc::new(Snapshot { parts });
        }
        s.clear_tmp();
        let mut streaming = need_rebuild;
        if m.parts_null && m.watermark == 0 && !streaming {
            if let Ok(n) = log_bytes(&fs, &s.log_dir()) {
                if n > REPLAY_TAIL_BYTES {
                    streaming = true;
                }
            }
        }
        let mut rt: Option<DayRouter> = if streaming { Some(DayRouter::new(fs.clone(), &s.tmp_dir())?) } else { None };
        let mut changed = false;
        let wal = {
            let mut g = s.mu.write();
            let g = &mut *g;
            let res = recover_log(fs.clone(), &s.log_dir(), replay_from, opts.segment_bytes, |r| {
                g.durable = r.lsn;
                if let Some(rt) = rt.as_mut() {
                    match r.kind {
                        KIND_EVENT => {
                            let mut p = vec![];
                            append_event(&mut p, r.lsn, &r.ev);
                            return rt.add(&r.ev.site, r.ev.ts, &p);
                        }
                        KIND_TOMB => rt.tombs.push(r.tomb),
                        _ => {}
                    }
                    return Ok(());
                }
                match r.kind {
                    KIND_EVENT => add_tail(g, r.lsn, &r.ev),
                    KIND_TOMB => {
                        apply_tombstone(g, r.tomb);
                        changed = true;
                    }
                    _ => {}
                }
                Ok(())
            });
            match res {
                Ok(w) => {
                    g.durable = w.next - 1;
                    w
                }
                Err(e) => {
                    if let Some(rt) = rt.as_mut() {
                        rt.cleanup();
                    }
                    return Err(e);
                }
            }
        };
        let weak = Arc::downgrade(&s);
        let handle = wal.start(Box::new(move |recs, last| {
            if let Some(s) = weak.upgrade() {
                s.on_durable(recs, last);
            }
        }));
        let _ = s.w.set(handle);
        if opts.scrub_on_open {
            let s2 = s.clone();
            let h = std::thread::spawn(move || {
                let _ = s2.scrub_log();
            });
            s.bg.lock().push(h);
        }
        if let Some(mut rt) = rt {
            let res = {
                let _c = s.compact_mu.lock();
                failpoint("rebuild-start");
                let gen = s.mu.read().gen + 1;
                let built = s.routed_parts(&mut rt, gen);
                rt.cleanup();
                let durable = s.mu.read().durable;
                built.and_then(|b| s.install_rebuilt(b, durable, gen, std::mem::take(&mut rt.tombs)))
            };
            if let Err(e) = res {
                s.close();
                return Err(e);
            }
            return Ok(s);
        }
        if changed {
            let _c = s.compact_mu.lock();
            if let Err(e) = s.write_manifest() {
                drop(_c);
                s.close();
                return Err(e);
            }
        }
        if let Err(e) = s.remove_orphans() {
            s.close();
            return Err(e);
        }
        Ok(s)
    }

    pub fn scrub_log(&self) -> Result<()> {
        let durable = self.mu.read().durable;
        let r = scrub_log(&self.fs, &self.log_dir(), durable);
        *self.scrub_err.lock() = r.as_ref().err().cloned();
        r
    }

    pub fn log_health(&self) -> Option<Error> {
        self.scrub_err.lock().clone()
    }

    fn on_durable(&self, recs: &[AppendReq], last: u64) {
        let over;
        {
            let mut g = self.mu.write();
            for r in recs {
                if let Some(t) = &r.tomb {
                    apply_tombstone(&mut g, t.clone());
                    continue;
                }
                for (i, e) in r.events.iter().enumerate() {
                    add_tail(&mut g, r.lsn + i as u64, e);
                }
            }
            g.durable = last;
            over = self.opts.auto_compact_rows > 0 && g.tail_rows >= self.opts.auto_compact_rows;
        }
        if over && self.compacting.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire).is_ok() {
            if let Some(s) = self.me.upgrade() {
                let h = std::thread::spawn(move || {
                    if let Err(e) = s.compact() {
                        s.w().fail(Error::msg(format!("background compaction: {e}")));
                    }
                    s.compacting.store(false, Ordering::Release);
                });
                self.bg.lock().push(h);
            }
        }
    }

    /// Durably logs events: returns Ok only after fsync. A batch is valid or rejected as a whole.
    pub fn append(&self, events: Vec<Event>) -> Result<()> {
        if events.is_empty() {
            return Ok(());
        }
        for e in &events {
            e.validate()?;
        }
        self.w().submit(AppendReq { events, tomb: None, rotate: false, lsn: 0, done: None })
    }

    pub fn durable(&self) -> u64 {
        self.mu.read().durable
    }

    pub fn tail_rows(&self) -> usize {
        self.mu.read().tail_rows
    }

    pub fn sites(&self) -> Vec<String> {
        let g = self.mu.read();
        let mut s: std::collections::BTreeSet<String> = g.snap.parts.keys().cloned().collect();
        for k in g.tail.keys() {
            s.insert(k.0.clone());
        }
        s.into_iter().collect()
    }

    /// Builds and durably names a part (not yet referenced by a manifest).
    fn write_part(&self, site: &str, day: i64, v: &View, gen: u64) -> Result<(Part, ManifestPart)> {
        let data = encode_part(site, v)?;
        let rel = join(&hex_site(site), &format!("{day}-{gen}.col"));
        let dir = join(&self.parts_dir(), &hex_site(site));
        self.fs.mkdir_all(&dir)?;
        let path = join(&self.parts_dir(), &rel);
        let tmp = format!("{path}.tmp");
        {
            let mut f = self.fs.create(&tmp)?;
            f.write(&data)?;
            failpoint("part-before-fsync");
            f.sync()?;
        }
        failpoint("part-before-rename");
        self.fs.rename(&tmp, &path)?;
        failpoint("part-after-rename");
        let p = open_part(&*self.fs, &path, next_view_id(), self.cache.clone())?;
        Ok((p, ManifestPart { site: site.to_string(), day, file: rel, rows: v.rows() }))
    }

    fn rel_part(&self, p: &Part) -> String {
        let pd = self.parts_dir();
        p.path.strip_prefix(&pd).map(|r| r.trim_start_matches('/').to_string()).unwrap_or_else(|| p.path.clone())
    }

    fn manifest_of(&self, g: &Inner, parts: &HashMap<String, HashMap<i64, Arc<Part>>>, w: u64, gen: u64, tombs: Vec<Tombstone>) -> Manifest {
        let _ = g;
        let mut m = Manifest { version: MANIFEST_VERSION, part_version: PART_VERSION, watermark: w, gen, tombstones: tombs, ..Default::default() };
        for (site, days) in parts {
            for (&day, p) in days {
                m.parts.push(ManifestPart { site: site.clone(), day, file: self.rel_part(p), rows: p.rows });
            }
        }
        m
    }

    /// Persists the current snapshot and tombstones. Caller holds compact_mu.
    fn write_manifest(&self) -> Result<()> {
        let mut m = {
            let g = self.mu.read();
            self.manifest_of(&g, &g.snap.parts, g.watermark, g.gen, g.tombs.clone())
        };
        write_file_atomic(&*self.fs, &self.manifest_path(), &encode_manifest(&mut m), "manifest")
    }

    /// Deletes part files no manifest references.
    fn remove_orphans(&self) -> Result<()> {
        let live: std::collections::HashSet<String> = {
            let g = self.mu.read();
            g.snap.parts.values().flat_map(|d| d.values()).map(|p| self.rel_part(p)).collect()
        };
        let pd = self.parts_dir();
        for d in self.fs.read_dir(&pd)? {
            let names = self.fs.read_dir(&join(&pd, &d))?;
            let mut removed = false;
            for n in names {
                if !live.contains(&join(&d, &n)) {
                    failpoint("orphan-remove");
                    self.fs.remove(&join(&join(&pd, &d), &n))?;
                    removed = true;
                }
            }
            if removed {
                self.fs.sync_dir(&join(&pd, &d))?;
            }
        }
        Ok(())
    }

    fn sync_part_dirs(&self, sites: &std::collections::BTreeSet<String>) -> Result<()> {
        for site in sites {
            self.fs.sync_dir(&join(&self.parts_dir(), &hex_site(site)))?;
        }
        if !sites.is_empty() {
            self.fs.sync_dir(&self.parts_dir())?;
        }
        Ok(())
    }

    fn routed_parts(&self, rt: &mut DayRouter, gen: u64) -> Result<HashMap<SiteDay, Part>> {
        let out: Mutex<HashMap<SiteDay, Part>> = Mutex::new(HashMap::new());
        rt.each_day(&|k: &SiteDay, m: MemDay| {
            let v = View::Merged(Arc::new(MergedView::new(k.1, None, m.into_snap())));
            let (p, _) = self.write_part(&k.0, k.1, &v, gen)?;
            out.lock().insert(k.clone(), p);
            Ok(())
        })?;
        let out = out.into_inner();
        let sites = out.keys().map(|k| k.0.clone()).collect();
        self.sync_part_dirs(&sites)?;
        Ok(out)
    }

    fn clear_tmp(&self) {
        if let Ok(names) = self.fs.read_dir(&self.tmp_dir()) {
            for n in names {
                let _ = self.fs.remove(&join(&self.tmp_dir(), &n));
            }
        }
    }

    /// Drops the tail rows the new watermark covers.
    fn trim_tail(g: &mut Inner, w: u64) {
        let keys: Vec<SiteDay> = g.tail.keys().cloned().collect();
        for k in keys {
            let td = g.tail.get(&k).unwrap();
            let n = td.m.count_up_to(w);
            if n == 0 {
                continue;
            }
            g.tail_rows -= n;
            if n == td.m.len() {
                g.tail.remove(&k);
                continue;
            }
            let rest = rest_of(&td.m, n);
            g.tail.insert(k, TailDay { id: next_view_id(), m: rest });
        }
    }

    fn install_rebuilt(&self, built: HashMap<SiteDay, Part>, w: u64, gen: u64, tombs: Vec<Tombstone>) -> Result<()> {
        let mut parts: HashMap<String, HashMap<i64, Arc<Part>>> = HashMap::new();
        for (k, p) in built {
            parts.entry(k.0).or_default().insert(k.1, Arc::new(p));
        }
        let mut m = {
            let g = self.mu.read();
            self.manifest_of(&g, &parts, w, gen, tombs.clone())
        };
        failpoint("rebuild-before-manifest");
        write_file_atomic(&*self.fs, &self.manifest_path(), &encode_manifest(&mut m), "manifest")?;
        {
            let mut g = self.mu.write();
            g.snap = Arc::new(Snapshot { parts });
            g.watermark = w;
            g.gen = gen;
            g.tombs = tombs;
            Self::trim_tail(&mut g, w);
        }
        self.view_mu.lock().views.clear();
        self.remove_orphans()
    }

    /// Writes parts on up to 4 threads and fsyncs their directories.
    fn build_parts(&self, jobs: Vec<(SiteDay, View)>, gen: u64) -> Result<HashMap<SiteDay, Part>> {
        let out: Mutex<HashMap<SiteDay, Part>> = Mutex::new(HashMap::new());
        let first_err: Mutex<Option<Error>> = Mutex::new(None);
        let next = std::sync::atomic::AtomicUsize::new(0);
        std::thread::scope(|s| {
            for _ in 0..4.min(jobs.len()) {
                s.spawn(|| loop {
                    let i = next.fetch_add(1, Ordering::Relaxed);
                    if i >= jobs.len() {
                        return;
                    }
                    let (k, v) = &jobs[i];
                    match self.write_part(&k.0, k.1, v, gen) {
                        Ok((p, _)) => {
                            out.lock().insert(k.clone(), p);
                        }
                        Err(e) => {
                            let mut f = first_err.lock();
                            if f.is_none() {
                                *f = Some(e);
                            }
                        }
                    }
                });
            }
        });
        if let Some(e) = first_err.into_inner() {
            return Err(e);
        }
        let sites = jobs.iter().map(|(k, _)| k.0.clone()).collect();
        self.sync_part_dirs(&sites)?;
        Ok(out.into_inner())
    }

    /// Moves everything acknowledged so far from the tail into part files. New parts only count
    /// once the manifest (written last, atomically) references them.
    pub fn compact(&self) -> Result<()> {
        let _c = self.compact_mu.lock();
        if let Some(e) = self.w().err() {
            return Err(e);
        }
        let (w, jobs, gen, watermark) = {
            let g = self.mu.read();
            if g.closed {
                return Err(Error::msg("store closed"));
            }
            let w = g.durable;
            let mut jobs = vec![];
            for (k, td) in &g.tail {
                let n = td.m.count_up_to(w);
                if n == 0 {
                    continue;
                }
                let base = g.snap.parts.get(&k.0).and_then(|d| d.get(&k.1)).map(|p| View::Part(p.clone()));
                jobs.push((k.clone(), View::Merged(Arc::new(MergedView::new(k.1, base, td.m.snap_n(n))))));
            }
            (w, jobs, g.gen + 1, g.watermark)
        };
        if w == watermark && jobs.is_empty() {
            return Ok(());
        }
        failpoint("compact-start");
        let built = self.build_parts(jobs, gen)?;
        failpoint("compact-before-manifest");
        let (parts, mut m) = {
            let g = self.mu.read();
            let mut parts = parts_clone(&g.snap.parts);
            for (k, p) in built {
                parts.entry(k.0).or_default().insert(k.1, Arc::new(p));
            }
            let m = self.manifest_of(&g, &parts, w, gen, g.tombs.clone());
            (parts, m)
        };
        write_file_atomic(&*self.fs, &self.manifest_path(), &encode_manifest(&mut m), "manifest")?;
        failpoint("compact-after-manifest");
        {
            let mut g = self.mu.write();
            g.snap = Arc::new(Snapshot { parts });
            g.watermark = w;
            g.gen = gen;
            Self::trim_tail(&mut g, w);
        }
        self.view_mu.lock().views.clear();
        self.remove_orphans()?;
        failpoint("compact-after-orphans");
        if !self.opts.no_compress_log {
            compress_sealed(&*self.fs, &self.log_dir(), self.active_seq_lower_bound())?;
        }
        Ok(())
    }

    fn active_seq_lower_bound(&self) -> u64 {
        match list_segments(&*self.fs, &self.log_dir()) {
            Ok(s) if !s.is_empty() => s[s.len() - 1].seq,
            _ => 0,
        }
    }

    fn tombstone_op(&self, t: Tombstone) -> Result<()> {
        let _c = self.compact_mu.lock();
        self.w().submit(AppendReq { events: vec![], tomb: Some(t), rotate: false, lsn: 0, done: None })?;
        failpoint("tomb-after-log");
        self.write_manifest()?;
        failpoint("tomb-after-manifest");
        self.remove_orphans()
    }

    /// Removes all current data of a site.
    pub fn delete_site(&self, site: &str) -> Result<()> {
        if site.is_empty() {
            return Err(Error::msg("empty site"));
        }
        self.tombstone_op(Tombstone { lsn: 0, site: site.to_string(), before: WHOLE_SITE })
    }

    /// Removes events of days before first_kept_day, for one site or all ("").
    pub fn drop_before(&self, site: &str, first_kept_day: i64) -> Result<()> {
        self.tombstone_op(Tombstone { lsn: 0, site: site.to_string(), before: first_kept_day * DAY_US })
    }

    pub fn apply_retention(&self, site: &str, n: i64, now_us: i64) -> Result<()> {
        self.drop_before(site, day_of(now_us) - n)
    }

    /// Physically removes dead events from the log and torn-tail files.
    pub fn gc_log(&self) -> Result<()> {
        let _c = self.compact_mu.lock();
        self.w().submit(AppendReq { events: vec![], tomb: None, rotate: true, lsn: 0, done: None })?;
        let tombs = self.mu.read().tombs.clone();
        let active = self.active_seq_lower_bound();
        let ld = self.log_dir();
        let segs = list_segments(&*self.fs, &ld)?;
        let dead = |r: &Record| r.kind == KIND_EVENT && tombs.iter().any(|t| r.lsn < t.lsn && t.covers(&r.ev.site, r.ev.ts));
        for seg in segs {
            if seg.seq >= active {
                continue;
            }
            gc_segment(&*self.fs, &ld, &seg, dead)?;
            failpoint("log-gc-segment");
        }
        for n in self.fs.read_dir(&ld)? {
            if n.contains(".torn-") {
                self.fs.remove(&join(&ld, &n))?;
            }
        }
        self.fs.sync_dir(&ld)
    }

    /// SHA-256 of every live part file keyed by "site/day", and the watermark they cover.
    pub fn part_digests(&self) -> Result<(BTreeMap<String, String>, u64)> {
        let _c = self.compact_mu.lock();
        let (w, ps) = {
            let g = self.mu.read();
            (g.watermark, g.snap.parts.values().flat_map(|d| d.values().cloned()).collect::<Vec<_>>())
        };
        let mut out = BTreeMap::new();
        for p in ps {
            let b = self.fs.read_file(&p.path)?;
            out.insert(format!("{}/{}", p.site, p.day), hex(&Sha256::digest(&b)));
        }
        Ok((out, w))
    }

    /// Paths of the live parts keyed by "site/day".
    pub fn part_paths(&self) -> BTreeMap<String, String> {
        let g = self.mu.read();
        g.snap.parts.values().flat_map(|d| d.values()).map(|p| (format!("{}/{}", p.site, p.day), p.path.clone())).collect()
    }

    /// Throws away all derived files and regenerates them from the log.
    pub fn rebuild(&self) -> Result<()> {
        let _c = self.compact_mu.lock();
        if let Some(e) = self.w().err() {
            return Err(e);
        }
        let (w, gen) = {
            let g = self.mu.read();
            (g.durable, g.gen + 1)
        };
        let mut rt = route_log(self.fs.clone(), &self.log_dir(), &self.tmp_dir(), w)?;
        failpoint("rebuild-start");
        let built = self.routed_parts(&mut rt, gen);
        rt.cleanup();
        let built = built?;
        let tombs = std::mem::take(&mut rt.tombs);
        self.install_rebuilt(built, w, gen, tombs)
    }

    pub fn repair(&self) -> Result<()> {
        self.rebuild()
    }

    /// Stops the writer. Acknowledged events are already durable.
    pub fn close(&self) {
        let me = std::thread::current().id();
        loop {
            let hs: Vec<_> = std::mem::take(&mut *self.bg.lock());
            if hs.is_empty() {
                break;
            }
            for h in hs {
                if h.thread().id() != me {
                    let _ = h.join();
                }
            }
        }
        let _c = self.compact_mu.lock();
        {
            let mut g = self.mu.write();
            if g.closed {
                return;
            }
            g.closed = true;
        }
        if let Some(w) = self.w.get() {
            w.close();
        }
        let mut g = self.mu.write();
        g.snap = Arc::new(Snapshot::default());
        drop(g);
        self.view_mu.lock().views.clear();
    }

    pub fn stats(&self) -> Stats {
        let g = self.mu.read();
        let (tb, tv) = self.w.get().map(|w| *w.shared.torn_bytes.lock()).unwrap_or((0, 0));
        let mut st = Stats { tail_rows: g.tail_rows, watermark: g.watermark, durable: g.durable, rebuilt_on_open: self.rebuilt_on_open.load(Ordering::Relaxed), torn_bytes: tb, torn_valid_frames: tv, ..Default::default() };
        for days in g.snap.parts.values() {
            for p in days.values() {
                st.parts += 1;
                st.part_rows += p.rows;
            }
        }
        st
    }

    // ---- reading ----

    /// The current parts and tail views of a site, sorted by day.
    pub fn snapshot_read(&self, site: &str) -> Result<(Arc<Snapshot>, Vec<View>)> {
        let (sn, mut days, tails) = {
            let g = self.mu.read();
            if g.closed {
                return Err(Error::msg("store closed"));
            }
            let sn = g.snap.clone();
            let mut days: BTreeMap<i64, View> = BTreeMap::new();
            if let Some(d) = sn.parts.get(site) {
                for (&day, p) in d {
                    days.insert(day, View::Part(p.clone()));
                }
            }
            let mut tails = vec![];
            let mut vc = self.view_mu.lock();
            for (k, td) in &g.tail {
                if k.0 != site {
                    continue;
                }
                let base = sn.parts.get(site).and_then(|d| d.get(&k.1));
                let base_id = base.map(|p| p.id);
                let n = td.m.len();
                // Reuse the merged view while the tail day is unchanged; snapshot it under the lock.
                let hit = vc.views.get(k).filter(|e| e.base == base_id && e.mem == td.id && e.n == n).map(|e| e.view.clone());
                let v = match hit {
                    Some(v) => v,
                    None => {
                        let v = View::Merged(Arc::new(MergedView::new(k.1, base.map(|p| View::Part(p.clone())), td.m.snap())));
                        vc.views.insert(k.clone(), ViewEnt { base: base_id, n, mem: td.id, view: v.clone() });
                        v
                    }
                };
                tails.push((k.1, v));
            }
            (sn, days, tails)
        };
        for (d, v) in tails {
            days.insert(d, v);
        }
        Ok((sn, days.into_values().collect()))
    }

    /// The chain index of a site for exactly these views.
    pub fn stitch_for(&self, site: &str, views: &[View]) -> Result<Arc<Stitch>> {
        let sig = view_sig(views);
        if let Some(prev) = self.view_mu.lock().stitches.get(site) {
            if prev.sig == sig {
                return Ok(prev.clone());
            }
        }
        let st = Arc::new(build_stitch(views)?);
        self.view_mu.lock().stitches.insert(site.to_string(), st.clone());
        Ok(st)
    }

    /// The site's index for exactly these views, building it if they changed.
    pub fn cached_index<'v>(&self, stable: bool, site: &str, views: &'v [View], sources: impl Fn(&'v [View]) -> Result<Vec<IdSource<'v>>>) -> Result<Arc<DenseIndex>> {
        let sig = view_sig(views);
        {
            let c = self.idx_mu.lock();
            let m = if stable { &c.stbl } else { &c.user };
            if let Some(d) = m.get(site) {
                if d.sig == sig {
                    return Ok(d.clone());
                }
            }
        }
        let srcs = sources(views)?;
        let d = Arc::new(build_index(&srcs, sig)?);
        let mut c = self.idx_mu.lock();
        let c = &mut *c;
        if stable {
            c.stbl.insert(site.to_string(), d.clone());
        } else {
            c.user.insert(site.to_string(), d.clone());
        }
        let mut total: usize = c.user.values().chain(c.stbl.values()).map(|x| x.size()).sum();
        for m in [&mut c.user, &mut c.stbl] {
            let keys: Vec<String> = m.keys().cloned().collect();
            for k in keys {
                if total <= INDEX_BUDGET {
                    return Ok(d);
                }
                let x = m.get(&k).unwrap();
                if !Arc::ptr_eq(x, &d) {
                    total -= x.size();
                    m.remove(&k);
                }
            }
        }
        Ok(d)
    }

    /// The numbering used to count distinct users of work: none for one day, a throwaway index for
    /// a few days, a kept one for longer ranges.
    fn visitor_index(&self, site: &str, views: &[View], work: &[View]) -> Result<Option<Arc<DenseIndex>>> {
        if work.len() <= 1 {
            return Ok(None);
        }
        if work.len() <= MAX_ADHOC_DAYS {
            let srcs = user_sources(work)?;
            return Ok(Some(Arc::new(build_index(&srcs, vec![])?)));
        }
        Ok(Some(self.cached_index(false, site, views, |v| user_sources(v))?))
    }

    /// Runs one aggregation.
    pub fn query(&self, q: &Query) -> Result<Vec<Row>> {
        let c = compile(q.clone())?;
        let (_sn, views) = self.snapshot_read(&q.site)?;
        let st = if c.sessions { Some(self.stitch_for(&q.site, &views)?) } else { None };
        let work = views_in_range(&views, q.from, q.to);
        let mut idx = None;
        let mut n_dense = 0;
        if c.metrics & M_VISITORS != 0 {
            idx = self.visitor_index(&q.site, &views, &work)?;
            if let Some(i) = &idx {
                n_dense = i.n;
            } else if work.len() == 1 {
                n_dense = work[0].num_users()?;
            }
        }
        let idx_ref = idx.as_deref();
        let parts: Vec<Partial> = crate::analysis::par_map(work.len(), |i| {
            let gm = idx_ref.and_then(|x| x.maps.get(&work[i].id())).map(|m| &m[..]);
            scan_view(&c, &work[i], st.as_deref(), gm)
        })?;
        merge_partials(&c, st.as_deref(), &parts, n_dense)
    }

    /// A query on its range and on the previous range.
    pub fn compare(&self, q: &Query) -> Result<(Vec<Row>, Vec<Row>)> {
        let cur = self.query(q)?;
        let (pf, pt) = previous_range(q.from, q.to, &q.tz)?;
        let mut p = q.clone();
        p.from = pf;
        p.to = pt;
        Ok((cur, self.query(&p)?))
    }

    /// Distinct visitors with a pageview in the 5 minutes before now, tail included.
    pub fn realtime(&self, site: &str, now: i64) -> Result<i64> {
        let rows = self.query(&Query { site: site.to_string(), from: now - 5 * 60_000_000, to: now + 1, metrics: M_VISITORS, ..Default::default() })?;
        Ok(rows[0].visitors)
    }
}

impl Drop for Store {
    fn drop(&mut self) {
        if let Some(w) = self.w.get() {
            w.close();
        }
    }
}

fn add_tail(g: &mut Inner, lsn: u64, e: &Event) {
    let k = (e.site.clone(), day_of(e.ts));
    let td = g.tail.entry(k).or_insert_with(|| TailDay { id: next_view_id(), m: MemDay::new(&e.site, day_of(e.ts)) });
    td.m.add(lsn, e);
    g.tail_rows += 1;
}

/// Removes what t covers from the tail and the current snapshot.
fn apply_tombstone(g: &mut Inner, t: Tombstone) {
    if !g.tombs.iter().any(|x| x.lsn == t.lsn) {
        g.tombs.push(t.clone());
    }
    let keys: Vec<SiteDay> = g.tail.keys().cloned().collect();
    for k in keys {
        if !t.site.is_empty() && t.site != k.0 {
            continue;
        }
        if k.1 * DAY_US >= t.before {
            continue;
        }
        let m = &g.tail.get(&k).unwrap().m;
        let mut n = MemDay::new(&k.0, k.1);
        for i in 0..m.len() {
            if !(m.lsn[i] < t.lsn && t.covers(&k.0, m.ts[i])) {
                let ev = m.event(i);
                n.add(m.lsn[i], &ev);
            }
        }
        g.tail_rows = g.tail_rows + n.len() - m.len();
        if n.is_empty() {
            g.tail.remove(&k);
        } else {
            g.tail.insert(k, TailDay { id: next_view_id(), m: n });
        }
    }
    let mut parts = parts_clone(&g.snap.parts);
    let mut drop_any = false;
    parts.retain(|site, days| {
        if !t.site.is_empty() && &t.site != site {
            return true;
        }
        days.retain(|&day, _| {
            // Tombstones are day-aligned; parts hold only events with lower LSNs.
            let gone = (day + 1) * DAY_US <= t.before;
            drop_any |= gone;
            !gone
        });
        !days.is_empty()
    });
    if drop_any {
        g.snap = Arc::new(Snapshot { parts });
    }
}

pub fn hex(b: &[u8]) -> String {
    let mut s = String::with_capacity(b.len() * 2);
    for x in b {
        s.push_str(&format!("{x:02x}"));
    }
    s
}

/// Derives every part from the log alone, a day at a time; SHA-256 of each part keyed "site/day"
/// (exact bytes) and of its canonical form (zstd sections decompressed).
pub fn rebuild_digests(fs: Option<FsRef>, dir: &str, up_to: u64) -> Result<(BTreeMap<String, String>, BTreeMap<String, String>)> {
    let fs = fs.unwrap_or_else(os_fs);
    let mut rt = route_log(fs.clone(), &join(dir, "log"), &join(dir, "tmp"), up_to)?;
    let out: Mutex<(BTreeMap<String, String>, BTreeMap<String, String>)> = Mutex::new(Default::default());
    let r = rt.each_day(&|k: &SiteDay, m: MemDay| {
        let v = View::Merged(Arc::new(MergedView::new(k.1, None, m.into_snap())));
        let b = encode_part(&k.0, &v)?;
        let key = format!("{}/{}", k.0, k.1);
        let h = hex(&Sha256::digest(&b));
        let c = crate::canon::canonical_digest(&b)?;
        let mut o = out.lock();
        o.0.insert(key.clone(), h);
        o.1.insert(key, c);
        Ok(())
    });
    rt.cleanup();
    r?;
    Ok(out.into_inner())
}
