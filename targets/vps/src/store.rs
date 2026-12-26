//! The core's storage interface (core/app/src/store.rs) over plain files, for one process.
//!
//!   sites/<host>/log/<first id>.log   what came in since the manifest was written (log.rs)
//!   sites/<host>/manifest             replaced as a whole; what it names and means is the core's business
//!   sites/<host>/seg, tab             objects: written once, never changed
//!   sites/<host>/notes.json, salt/    documents, replaced as a whole; keys.json too
//!
//! What only a single process can do lives here: the log's tail stays in memory, and one writer thread per site puts
//! everything that came in during a write into the next one, with one fsync. Two processes never serve one directory
//! (main.rs locks it); the commands may change documents beside a running server, so those are read again when changed.
use crate::files;
use crate::js::{hex, sha256};
use crate::log::{self, Log};
use crate::time::now_us;
use hbapp::site::Manifest;
use hbapp::store::{summed, Entry, NewRec, Op, Rec, Replies, Reply, Rule, Snapshot, Store, Ver};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::cell::RefCell;
use std::fs::{self, File};
use std::future::Future;
use std::io;
use std::os::unix::fs::{FileExt, MetadataExt};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, RwLock};
use std::task::{Context, Poll, Wake, Waker};
use std::time::{Duration, Instant};
use tokio::sync::SetOnce;

/// records nobody waits for are written after this long, unless others take them along
const SOON: Duration = Duration::from_secs(1);
/// how many keys of `Rule::Last` are remembered; forgetting them only costs repeated records
const LAST_MAX: usize = 50_000;

fn ver(b: &[u8]) -> Ver {
    hex(&sha256(b)[..16])
}

/// answers "is it on the disk" for everybody whose records went into one write
pub type Ticket = SetOnce<Result<(), String>>;

/// waits for a future on a thread that may block
fn block_on<T>(f: impl Future<Output = T>) -> T {
    struct Unpark(std::thread::Thread);
    impl Wake for Unpark {
        fn wake(self: Arc<Self>) {
            self.0.unpark();
        }
    }
    let (mut f, w) = (std::pin::pin!(f), Waker::from(Arc::new(Unpark(std::thread::current()))));
    loop {
        match f.as_mut().poll(&mut Context::from_waker(&w)) {
            Poll::Ready(t) => return t,
            Poll::Pending => std::thread::park(),
        }
    }
}
#[derive(Default)]
struct Queue {
    recs: Vec<NewRec>,
    since: Option<Instant>,
    ticket: Arc<Ticket>,
    /// somebody waits for the write
    wait: bool,
}
/// the file and what only its writer needs
struct Writer {
    log: Log,
    /// `Rule::Last`: key -> hash of the data stored last
    last: HashMap<String, [u8; 32]>,
}
struct Mem {
    q: Queue,
    man: Option<(Ver, Arc<[u8]>)>,
    tail: Vec<Arc<Rec>>,
    since: i64,
}
struct Site {
    host: String,
    dir: PathBuf,
    // locked in this order
    commit: Mutex<()>,
    log: Mutex<Writer>,
    mem: Mutex<Mem>,
    wake: Condvar,
}
/// (inode, modified, length): every replacement is a new file
type Stamp = (u64, i64, i64, u64);
type Doc = (Stamp, Ver, Arc<[u8]>);

pub struct Disk {
    data: PathBuf,
    sites: RwLock<BTreeMap<String, Arc<Site>>>,
    docs: Mutex<HashMap<String, Doc>>,
}

impl Site {
    /// Opens (or creates) the site's directory and starts its writer thread.
    fn open(dir: &Path, host: &str, accept: bool) -> Result<Arc<Site>, String> {
        let io = |e: io::Error| format!("{}: {e}", dir.display());
        for d in ["log", "seg", "tab", "salt"] {
            files::make_dir(&dir.join(d)).map_err(io)?;
        }
        let (mp, log_dir) = (dir.join("manifest"), dir.join("log"));
        let man = match fs::read(&mp) {
            Ok(b) => Some(b),
            Err(e) if e.kind() == io::ErrorKind::NotFound => None,
            Err(e) => return Err(format!("{}: {e}", mp.display())),
        };
        let pos = match &man {
            Some(b) => Manifest::read(b).map_err(|e| format!("{}: {e}. Restore a backup.", mp.display()))?.log_pos,
            None => {
                let logs = log::list(&log_dir).map_err(io)?;
                match logs.first() {
                    // Site::check looks for other data without a manifest
                    Some((1, _)) => {}
                    Some(_) => return Err(format!("{}: missing, but there is data beside it. Restore a backup.", mp.display())),
                    None => drop(Log::create(&log_dir, 1).map_err(io)?),
                }
                0
            }
        };
        let (log, tail) = Log::open(&log_dir, pos, accept)?;
        Log::trim(&log_dir, pos).map_err(io)?;
        let mem = Mem { q: Queue::default(), man: man.map(|b| (ver(&b), b.into())), tail: tail.into_iter().map(Arc::new).collect(), since: now_us() };
        let s = Arc::new(Site { host: host.into(), dir: dir.into(), commit: Mutex::new(()), log: Mutex::new(Writer { log, last: HashMap::new() }), mem: Mutex::new(mem), wake: Condvar::new() });
        // the thread ends with the last user of the site
        let w = Arc::downgrade(&s);
        std::thread::Builder::new().name("writer".into()).stack_size(256 << 10).spawn(move || while w.upgrade().is_some_and(|s| s.write_next()) {}).map_err(io)?;
        Ok(s)
    }

    /// One round of the only thread that appends to the log: waits for records, writes all there are with one fsync.
    fn write_next(&self) -> bool {
        let mut m = self.mem.lock().unwrap();
        while !m.q.wait {
            let left = match m.q.since {
                None => Duration::from_secs(5),
                Some(t) => SOON.saturating_sub(t.elapsed()),
            };
            if left.is_zero() {
                break;
            }
            m = self.wake.wait_timeout(m, left).unwrap().0;
            if m.q.since.is_none() {
                return true; // so that a site nobody uses any more can go
            }
        }
        drop(m);
        self.flush();
        true
    }
    fn flush(&self) {
        let w = &mut *self.log.lock().unwrap();
        let q = std::mem::take(&mut self.mem.lock().unwrap().q);
        let r = self.store(w, q.recs);
        if let Err(e) = &r {
            eprintln!("{}: records not stored: {e}", self.host);
        }
        let _ = q.ticket.set(r); // wakes them all; none has to take a lock to read it
    }
    fn store(&self, w: &mut Writer, new: Vec<NewRec>) -> Result<(), String> {
        let (mut recs, mut counts, mut said): (Vec<Rec>, HashMap<(u8, Vec<u8>), (usize, u32)>, HashMap<String, [u8; 32]>) = Default::default();
        for r in new {
            match r.rule {
                Rule::Keep => {}
                Rule::Count => match counts.entry((r.kind, r.data.clone())) {
                    std::collections::hash_map::Entry::Occupied(e) => {
                        e.into_mut().1 += 1;
                        continue;
                    }
                    std::collections::hash_map::Entry::Vacant(e) => drop(e.insert((recs.len(), 1))),
                },
                Rule::Last(k) => {
                    let h = sha256(&r.data);
                    if said.get(&k).or_else(|| w.last.get(&k)) == Some(&h) {
                        continue;
                    }
                    said.insert(k, h);
                }
            }
            recs.push(Rec { id: 0, kind: r.kind, data: r.data });
        }
        for ((_, data), (i, n)) in counts.into_iter().filter(|c| c.1 .1 > 1) {
            recs[i].data = summed(&data, n);
        }
        if recs.is_empty() {
            return Ok(());
        }
        w.log.append(&mut recs).map_err(|e| e.to_string())?;
        if w.last.len() + said.len() > LAST_MAX {
            w.last.clear();
        }
        w.last.extend(said);
        let m = &mut *self.mem.lock().unwrap();
        if m.tail.is_empty() {
            m.since = now_us();
        }
        m.tail.extend(recs.into_iter().map(Arc::new));
        Ok(())
    }
    /// Hands the records to the writer; the ticket tells when they are on the disk.
    fn enqueue(&self, recs: Vec<NewRec>, wait: bool) -> Arc<Ticket> {
        let (t, news) = {
            let q = &mut self.mem.lock().unwrap().q;
            q.recs.extend(recs);
            let news = q.since.is_none() || wait && !q.wait;
            q.since.get_or_insert_with(Instant::now);
            q.wait |= wait;
            (q.ticket.clone(), news)
        };
        // the writer has to hear of the first record and of the first one somebody waits for; the rest it finds
        if news {
            self.wake.notify_one();
        }
        t
    }
    fn append(&self, recs: Vec<NewRec>, wait: bool) -> Result<(), String> {
        let t = self.enqueue(recs, wait);
        if wait { block_on(t.wait()).clone() } else { Ok(()) }
    }
    fn snapshot(&self) -> Snapshot {
        // what was accepted without waiting counts too
        if self.mem.lock().unwrap().q.since.is_some() {
            let _ = self.append(vec![], true);
        }
        drop(self.log.lock().unwrap()); // a write that has just taken the queue
        let m = self.mem.lock().unwrap();
        Snapshot { manifest: m.man.clone(), tail: m.tail.clone(), since: m.since }
    }
    fn commit(&self, expect: Option<Ver>, manifest: Vec<u8>, pos: i64) -> Result<bool, String> {
        let _one = self.commit.lock().unwrap();
        let old = self.mem.lock().unwrap().man.clone();
        if old.map(|m| m.0) != expect {
            return Ok(false);
        }
        let p = self.dir.join("manifest");
        let err = |e: io::Error| format!("{}: {e}", p.display());
        // a new log file first, so that the ones before it can go as a whole
        self.log.lock().unwrap().log.rotate_after(pos).map_err(err)?;
        files::write_new(&p, &manifest).map_err(err)?;
        if let Err(e) = files::sync_dir(&self.dir).or_else(|_| files::sync_dir(&self.dir)) {
            // the new manifest is there, but may be gone after a power loss: no way to go on from memory
            eprintln!("{}; stopping, the next start reads what the disk has", err(e));
            std::process::exit(1);
        }
        {
            let m = &mut *self.mem.lock().unwrap();
            m.man = Some((ver(&manifest), manifest.into()));
            let n = m.tail.partition_point(|r| r.id <= pos);
            if n > 0 {
                m.tail.drain(..n);
                m.since = now_us();
            }
        }
        if let Err(e) = Log::trim(&self.dir.join("log"), pos) {
            eprintln!("{}: old log files stay until the next start: {e}", self.host);
        }
        Ok(true)
    }
}

impl Disk {
    pub fn new(data: &Path) -> Disk {
        Disk { data: data.into(), sites: RwLock::default(), docs: Mutex::default() }
    }
    /// false: it was open already
    pub fn open(&self, host: &str, accept: bool) -> Result<bool, String> {
        if self.sites.read().unwrap().contains_key(host) {
            return Ok(false);
        }
        let s = Site::open(&self.data.join("sites").join(host), host, accept)?;
        self.sites.write().unwrap().insert(host.into(), s);
        Ok(true)
    }
    pub fn close(&self, host: &str) {
        self.sites.write().unwrap().remove(host);
    }
    /// a panic while something was being changed: the disk is right, the memory may not be
    pub fn poisoned(&self) -> bool {
        self.docs.is_poisoned() || self.sites.is_poisoned() || self.sites.read().unwrap().values().any(|s| s.commit.is_poisoned() || s.log.is_poisoned() || s.mem.is_poisoned())
    }
    fn site(&self, host: &str) -> Result<Arc<Site>, String> {
        self.sites.read().unwrap().get(host).cloned().ok_or_else(|| format!("the data of {host} could not be opened"))
    }
    /// keys come from the core: made of checked host names, dates and hashes
    fn path(&self, key: &str) -> PathBuf {
        debug_assert!(!key.split('/').any(|p| p.is_empty() || p == ".."), "{key}");
        self.data.join(key)
    }

    fn doc(&self, key: &str) -> io::Result<Option<(Ver, Arc<[u8]>)>> {
        let p = self.path(key);
        let stamp = |m: fs::Metadata| (m.ino(), m.mtime(), m.mtime_nsec(), m.len());
        let gone = |e: io::Error| if e.kind() == io::ErrorKind::NotFound { Ok(None) } else { Err(e) };
        let now = match fs::metadata(&p) {
            Ok(m) => stamp(m),
            Err(e) => {
                self.docs.lock().unwrap().remove(key);
                return gone(e);
            }
        };
        if let Some(d) = self.docs.lock().unwrap().get(key).filter(|d| d.0 == now) {
            return Ok(Some((d.1.clone(), d.2.clone())));
        }
        let f = match File::open(&p) {
            Ok(f) => f,
            Err(e) => return gone(e),
        };
        let now = stamp(f.metadata()?);
        let mut b = vec![0; now.3 as usize];
        f.read_exact_at(&mut b, 0)?;
        let (v, b): (Ver, Arc<[u8]>) = (ver(&b), b.into());
        self.docs.lock().unwrap().insert(key.into(), (now, v.clone(), b.clone()));
        Ok(Some((v, b)))
    }
    fn swap(&self, key: &str, expect: Option<Ver>, data: &[u8]) -> io::Result<bool> {
        // against other threads and the commands (`humble token`)
        let lock = files::open_lock(&self.data.join("docs.lock"))?;
        lock.lock()?;
        if self.doc(key)?.map(|d| d.0) != expect {
            return Ok(false);
        }
        files::replace(&self.path(key), data)?;
        Ok(true)
    }
    fn read(&self, key: &str, ranges: &[(u32, u32)]) -> io::Result<Vec<Vec<u8>>> {
        let p = self.path(key);
        if ranges.is_empty() {
            return Ok(vec![fs::read(p)?]);
        }
        let f = File::open(p)?;
        ranges.iter().map(|(at, n)| {
            let mut b = vec![0; *n as usize];
            f.read_exact_at(&mut b, *at as u64).map(|_| b)
        }).collect()
    }
    fn delete(&self, keys: &[String], secret: bool) -> io::Result<()> {
        let mut dirs = BTreeSet::new();
        for k in keys {
            self.docs.lock().unwrap().remove(k);
            let p = self.path(k);
            if secret {
                files::wipe(&p)?;
            } else {
                files::remove(&p)?;
                dirs.extend(p.parent().map(Path::to_path_buf));
            }
        }
        dirs.iter().try_for_each(|d| files::sync_dir(d))
    }
    fn list(&self, prefix: &str) -> io::Result<Vec<Entry>> {
        let (dir, pre) = prefix.rsplit_once('/').unwrap_or(("", prefix));
        let mut v = Vec::new();
        let all = match fs::read_dir(self.data.join(dir)) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(v),
            r => r?,
        };
        for e in all {
            let e = e?;
            let (Ok(n), Ok(m)) = (e.file_name().into_string(), e.metadata()) else { continue };
            if n.starts_with(pre) && m.is_file() {
                v.push(Entry { key: format!("{dir}/{n}"), size: m.len(), age: (now_us() - m.mtime() * 1_000_000 - m.mtime_nsec() / 1000).max(0) });
            }
        }
        v.sort_by(|a, b| a.key.cmp(&b.key));
        Ok(v)
    }
}

impl Store for Disk {
    fn run(&self, ops: Vec<Op>) -> Replies {
        let mut dirs = BTreeSet::new();
        let mut out: Replies = Vec::with_capacity(ops.len());
        let mut puts = Vec::new();
        for (i, op) in ops.into_iter().enumerate() {
            let named = |k: &str| { let p = self.path(k); move |e: io::Error| format!("{}: {e}", p.display()) };
            out.push(match op {
                Op::Snapshot { site } => self.site(&site).map(|s| Reply::Snapshot(s.snapshot())),
                Op::Append { site, recs, durable } => self.site(&site).and_then(|s| s.append(recs, durable)).map(|_| Reply::Done),
                Op::Commit { site, expect, manifest, log_pos } => self.site(&site).and_then(|s| s.commit(expect, manifest, log_pos)).map(Reply::Swapped),
                Op::Doc { key } => self.doc(&key).map(Reply::Doc).map_err(named(&key)),
                Op::Swap { key, expect, data } => self.swap(&key, expect, &data).map(Reply::Swapped).map_err(named(&key)),
                Op::Read { key, ranges } => self.read(&key, &ranges).map(Reply::Bytes).map_err(|e| e.to_string()),
                Op::Put { key, data } => {
                    puts.push(i);
                    let p = self.path(&key);
                    dirs.extend(p.parent().map(Path::to_path_buf));
                    files::write_new(&p, &data).map(|_| Reply::Done).map_err(named(&key))
                }
                Op::Delete { keys, secret } => self.delete(&keys, secret).map(|_| Reply::Done).map_err(|e| e.to_string()),
                Op::List { prefix } => self.list(&prefix).map(Reply::List).map_err(named(prefix.trim_end_matches('/'))),
            });
        }
        // the new names of all objects of the batch, one fsync per directory
        if let Err(e) = dirs.iter().try_for_each(|d| files::sync_dir(d)) {
            puts.into_iter().for_each(|i| out[i] = Err(e.to_string()));
        }
        out
    }
}

/// The disk for a page view on an async task: says "stored" at once and leaves the ticket, so that the answer is ready
/// but must not be sent before the ticket says so too.
pub struct Later<'a>(pub &'a Disk, pub RefCell<Option<Arc<Ticket>>>);
impl Store for Later<'_> {
    fn run(&self, mut ops: Vec<Op>) -> Replies {
        if let [Op::Append { site, recs, durable: true }] = &mut ops[..] {
            return vec![self.0.site(site).map(|s| {
                *self.1.borrow_mut() = Some(s.enqueue(std::mem::take(recs), true));
                Reply::Done
            })];
        }
        self.0.run(ops)
    }
}
/// The disk after a write that failed: for the answer to the view that was in it.
pub struct Failed<'a>(pub &'a Disk, pub String);
impl Store for Failed<'_> {
    fn run(&self, ops: Vec<Op>) -> Replies {
        if matches!(ops[..], [Op::Append { .. }]) { vec![Err(self.1.clone())] } else { self.0.run(ops) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Config;
    use crate::testdir;
    use hbapp::env::Cache;
    use hbapp::http::{Client, Req};
    use hbapp::store::Job;
    use hbapp::Res;
    use std::future::Future;
    use std::pin::Pin;

    const T: i64 = 1_794_564_420_000_000;
    const DAY_US: i64 = 86_400_000_000;
    const UA: &str = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";

    fn open(d: &Path) -> Result<Disk, String> {
        let k = Disk::new(d);
        k.open("a.test", false)?;
        on(&k, T, |s| Box::pin(s.check())).map_err(|e| e.to_string())?;
        Ok(k)
    }
    /// something with the core's site at a moment
    fn on<R>(k: &Disk, now: i64, f: impl for<'a> FnOnce(&'a hbapp::site::Site<'a>) -> Pin<Box<dyn Future<Output = Res<R>> + 'a>>) -> Res<R> {
        let (cfg, cache) = (Config::new("a.test", "UTC"), Cache::new(1 << 20));
        let mut e = crate::host::env(&cfg.core, &cache);
        e.now = now;
        let e = &e;
        Job::new(|io| async move { f(&hbapp::site::Site { host: "a.test".into(), env: e, io: &io }).await }).drive(k)
    }
    fn hit(k: &Disk, n: i64) -> bool {
        let (cfg, cache) = (Config::new("a.test", "UTC"), Cache::new(1 << 20));
        let mut e = crate::host::env(&cfg.core, &cache);
        e.now = T + n;
        let body = format!(r#"{{"d":"a.test","u":"https://a.test/{n}","s":"desktop"}}"#).into_bytes();
        let q = Req { method: "POST".into(), path: "/_a/api/event".into(), headers: vec![("user-agent".into(), UA.into())], body, client: Client { ip: format!("10.0.0.{n}"), ..Client::default() }, ..Req::default() };
        hbapp::api::handle(&e, &q).drive(k).body == br#"{"ok":true}"#
    }
    fn fold(k: &Disk) -> Option<(&'static str, i64)> {
        on(k, T, |s| Box::pin(s.tick(T, true))).unwrap()
    }
    fn events(k: &Disk) -> i64 {
        let s = on(k, T, |s| Box::pin(s.stats())).unwrap();
        s.i("stored") + s.i("tail")
    }
    fn copy(from: &Path, to: &Path) {
        let _ = fs::remove_dir_all(to);
        fs::create_dir_all(to).unwrap();
        for e in fs::read_dir(from).unwrap().flatten() {
            if e.path().is_dir() { copy(&e.path(), &to.join(e.file_name())) } else { fs::copy(e.path(), to.join(e.file_name())).map(|_| ()).unwrap() }
        }
    }
    /// A site whose log is cut at any byte of its last records opens with every whole record, and older data is untouched.
    #[test]
    fn log_cut_at_every_byte_of_its_last_records() {
        let (d, w) = (testdir("site-cut"), testdir("site-cut-work"));
        let k = open(&d).unwrap();
        (0..5).for_each(|n| assert!(hit(&k, n)));
        assert_eq!(fold(&k), Some(("l0", 5)));
        let mut ends = vec![];
        let log = log::list(&d.join("sites/a.test/log")).unwrap().pop().unwrap().1;
        for n in 5..9 {
            ends.push(fs::metadata(&log).unwrap().len());
            assert!(hit(&k, n));
        }
        drop(k);
        let all = fs::metadata(&log).unwrap().len();
        for cut in ends[0]..=all {
            copy(&d, &w);
            File::options().write(true).open(w.join("sites/a.test/log").join(log.file_name().unwrap())).unwrap().set_len(cut).unwrap();
            let k = open(&w).unwrap();
            let whole = 5 + ends[1..].iter().chain([&all]).filter(|e| **e <= cut).count() as i64;
            assert_eq!(events(&k), whole, "cut at {cut}");
            assert!(hit(&k, 100));
            fold(&k);
            assert_eq!(events(&k), whole + 1);
        }
    }
    /// Damage of anything but the end of the log is an error that names the file.
    #[test]
    fn damage_is_refused() {
        let (d, w) = (testdir("site-bad"), testdir("site-bad-work"));
        let k = open(&d).unwrap();
        (0..5).for_each(|n| assert!(hit(&k, n)));
        fold(&k);
        drop(k);
        let name = |sub: &str| fs::read_dir(d.join("sites/a.test").join(sub)).unwrap().flatten().next().unwrap().file_name().into_string().unwrap();
        for f in ["manifest".to_string(), format!("seg/{}", name("seg")), format!("tab/{}", name("tab"))] {
            for gone in [true, false] {
                copy(&d, &w);
                let p = w.join("sites/a.test").join(&f);
                if gone { fs::remove_file(&p).unwrap() } else { fs::write(&p, &fs::read(&p).unwrap()[1..]).unwrap() }
                let e = open(&w).err().unwrap_or_else(|| panic!("{f} accepted"));
                assert!(e.contains(&f) && e.contains("backup"), "{e}");
            }
        }
    }
    #[test]
    fn salts_go_and_are_not_in_the_backup() {
        let d = testdir("salt");
        let k = open(&d).unwrap();
        assert!(hit(&k, 1));
        let salt = |k: &Disk| on(k, T, |s| Box::pin(s.salt(T.div_euclid(DAY_US)))).unwrap();
        let was = salt(&k);
        crate::backup::run(&d, &d.join("b.tar")).unwrap();
        let tar = fs::read(d.join("b.tar")).unwrap();
        assert!(!tar.windows(32).any(|w| w == was.as_bytes()) && !tar.windows(5).any(|w| w == b"/salt"));
        on(&k, T + DAY_US, |s| Box::pin(s.drop_salts(s.env.now))).unwrap();
        assert_eq!(salt(&k), was);
        on(&k, T + 4 * DAY_US, |s| Box::pin(s.drop_salts(s.env.now))).unwrap();
        assert!(fs::read_dir(d.join("sites/a.test/salt")).unwrap().next().is_none());
        assert_ne!(salt(&k), was);
    }
    /// What the interface promises about versions, seen from two threads and a second process's file.
    #[test]
    fn swap_and_commit_need_the_version() {
        let d = testdir("swap");
        let k = open(&d).unwrap();
        let swap = |expect: Option<Ver>, data: &[u8]| k.run(vec![Op::Swap { key: "keys.json".into(), expect, data: data.into() }]).pop().unwrap();
        let ver = || match k.run(vec![Op::Doc { key: "keys.json".into() }]).pop() { Some(Ok(Reply::Doc(x))) => x.map(|x| x.0), _ => panic!() };
        assert!(matches!(swap(None, b"one"), Ok(Reply::Swapped(true))) && matches!(swap(None, b"two"), Ok(Reply::Swapped(false))));
        let v = ver();
        files::replace(&d.join("keys.json"), b"by a command").unwrap();
        assert!(ver() != v && matches!(swap(v, b"two"), Ok(Reply::Swapped(false))) && matches!(swap(ver(), b"two"), Ok(Reply::Swapped(true))));
        let wins: usize = std::thread::scope(|s| {
            let v = ver();
            let t: Vec<_> = (0..8).map(|i| { let v = v.clone(); s.spawn(move || matches!(swap(v, &[i]), Ok(Reply::Swapped(true)))) }).collect();
            t.into_iter().map(|t| t.join().unwrap() as usize).sum()
        });
        assert_eq!(wins, 1);
        let commit = |expect: Option<Ver>| k.run(vec![Op::Commit { site: "a.test".into(), expect, manifest: b"x".into(), log_pos: 0 }]).pop().unwrap();
        assert!(matches!(commit(None), Ok(Reply::Swapped(false))) && matches!(commit(Some("other".into())), Ok(Reply::Swapped(false))));
    }
    /// Counters of one write become one record; a title said again is left out, also in a later write.
    #[test]
    fn rules_save_records() {
        let d = testdir("rules");
        let k = open(&d).unwrap();
        let rec = |kind, data: &str, rule| NewRec { kind, data: data.into(), rule };
        let add = |r: Vec<NewRec>| assert!(k.run(vec![Op::Append { site: "a.test".into(), recs: r, durable: true }])[0].is_ok());
        let title = |t: &str| rec(2, t, Rule::Last("t/x".into()));
        add(vec![rec(3, r#"["a",1]"#, Rule::Count), title("A"), rec(3, r#"["a",1]"#, Rule::Count), title("A"), rec(3, r#"["b",1]"#, Rule::Count), title("B")]);
        add(vec![title("B"), rec(3, r#"["a",1]"#, Rule::Count)]);
        add(vec![title("A")]);
        let tail = |k: &Disk| match k.run(vec![Op::Snapshot { site: "a.test".into() }]).pop() { Some(Ok(Reply::Snapshot(s))) => s.tail.iter().map(|r| format!("{}{}", r.kind, String::from_utf8_lossy(&r.data))).collect::<Vec<_>>().join(" "), _ => panic!() };
        assert_eq!(tail(&k), r#"3["a",2] 2A 3["b",1] 2B 3["a",1] 2A"#);
        drop(k);
        assert_eq!(tail(&open(&d).unwrap()), r#"3["a",2] 2A 3["b",1] 2B 3["a",1] 2A"#);
    }
}
