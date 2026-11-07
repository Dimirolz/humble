//! Test helpers shared by the integration tests: a power-loss filesystem (Go: crashfs_test.go), a
//! small seeded RNG and the event generators of Go's testutil_test.go / format_test.go.
#![allow(dead_code)]

use hstore::event::*;
use hstore::fs::{File, Fs};
use hstore::{Error, Event, Result};
use parking_lot::Mutex;
use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::sync::Arc;

pub const DAY2025: i64 = 1740787200000000; // 2025-03-01 UTC

/// splitmix64: a seeded generator (the tests need reproducibility, not Go's exact sequence).
#[derive(Clone)]
pub struct Rng(u64);

impl Rng {
    pub fn new(a: u64, b: u64) -> Rng {
        let mut r = Rng(a.wrapping_mul(0x9E3779B97F4A7C15) ^ b.wrapping_mul(0xD1B54A32D192ED03) ^ 0x1234_5678);
        r.u64();
        r
    }
    pub fn u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E3779B97F4A7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58476D1CE4E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D049BB133111EB);
        z ^ (z >> 31)
    }
    /// Uniform in [0, n); n > 0.
    pub fn int_n(&mut self, n: usize) -> usize {
        assert!(n > 0);
        ((self.u64() as u128 * n as u128) >> 64) as usize
    }
    pub fn i64_n(&mut self, n: i64) -> i64 {
        self.int_n(n as usize) as i64
    }
}

/// Go's tinyEvents: adversarial on time boundaries but small.
pub fn tiny_events(r: &mut Rng, n: usize, site: &str, base: i64) -> Vec<Event> {
    (0..n)
        .map(|_| {
            let mut e = Event { site: site.into(), ts: base + r.i64_n(3 * DAY_US), ..Default::default() };
            e.user[0] = r.int_n(8) as u8;
            e.typ = (r.int_n(5) / 4) as u8;
            e.strs[DIM_PATH] = format!("/p{}", r.int_n(6));
            e.strs[DIM_COUNTRY] = ["", "US", "DE"][r.int_n(3)].into();
            if e.typ == TYPE_CUSTOM {
                e.strs[DIM_EVENT_NAME] = "signup".into();
            }
            e
        })
        .collect()
}

/// Go's goldenEvents.
pub fn golden_events() -> Vec<Event> {
    let mut r = Rng::new(77, 1);
    let mut evs = tiny_events(&mut r, 300, "golden", DAY2025);
    for (i, e) in evs.iter_mut().enumerate() {
        if i % 3 == 0 {
            e.stable[0] = 1 + (i % 5) as u8;
        }
        if e.typ == TYPE_CUSTOM {
            e.strs[DIM_PROPS] = r#"{"plan":"pro"}"#.into();
        }
    }
    evs
}

// ---------------------------------------------------------------------------------------------
// crashFS: an in-memory filesystem with power-loss semantics:
//   - file data survives only if fsynced; a crash keeps the synced prefix plus a random part of the
//     unsynced bytes, possibly zeroed or scrambled (a torn or reordered write);
//   - directory entries (create, rename, remove) survive only after sync_dir of that directory,
//     except that a crash may also persist a random prefix of a directory's pending operations.
// kill -9 cannot test any of this: the page cache survives a process death.

#[derive(Default, Clone)]
struct Inode {
    data: Vec<u8>,
    durable: Vec<u8>,
}

#[derive(Clone)]
enum DirOp {
    Add(String, usize),
    Del(String),
    Rename(String, String, usize), // from, to, inode
}

#[derive(Default)]
struct MemDir {
    live: BTreeMap<String, usize>,
    durable: BTreeMap<String, usize>,
    pending: Vec<DirOp>,
}

pub struct State {
    dirs: BTreeMap<String, MemDir>,
    inodes: Vec<Inode>,
    /// crash when it reaches 0; negative means never
    pub ops_left: i64,
    pub crashed: bool,
    /// inject one I/O error when it reaches 0; negative means never
    pub eio_left: i64,
    r: Rng,
    pub ops: u64,
}

pub struct CrashFs {
    pub st: Mutex<State>,
}

pub fn crashed() -> Error {
    Error::Io(std::io::ErrorKind::Other, "simulated power loss".into())
}

fn eio() -> Error {
    Error::Io(std::io::ErrorKind::Other, "simulated EIO".into())
}

fn not_exist(p: &str) -> Error {
    Error::Io(std::io::ErrorKind::NotFound, format!("{p}: no such file"))
}

fn split(p: &str) -> (String, String) {
    let path = Path::new(p);
    let d = path.parent().map(|d| d.to_string_lossy().into_owned()).unwrap_or_else(|| ".".into());
    let d = if d.is_empty() { ".".into() } else { d };
    (d, path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default())
}

impl State {
    fn step(&mut self) -> Result<()> {
        if self.crashed {
            return Err(crashed());
        }
        self.ops += 1;
        if self.ops_left > 0 {
            self.ops_left -= 1;
            if self.ops_left == 0 {
                self.crashed = true;
                return Err(crashed());
            }
        }
        if self.eio_left > 0 {
            self.eio_left -= 1;
            if self.eio_left == 0 {
                return Err(eio());
            }
        }
        Ok(())
    }
    fn dir(&mut self, p: &str) -> &mut MemDir {
        self.dirs.entry(p.to_string()).or_default()
    }
    fn lookup(&self, p: &str) -> Option<usize> {
        let (d, n) = split(p);
        self.dirs.get(&d)?.live.get(&n).copied()
    }
    fn subdirs(&self, p: &str) -> Vec<String> {
        let pre = format!("{p}/");
        self.dirs.keys().filter_map(|k| k.strip_prefix(&pre)).filter(|r| !r.contains('/')).map(|r| r.to_string()).collect()
    }
}

fn apply_op(m: &mut BTreeMap<String, usize>, op: &DirOp) {
    match op {
        DirOp::Add(n, i) => {
            m.insert(n.clone(), *i);
        }
        DirOp::Del(n) => {
            m.remove(n);
        }
        DirOp::Rename(from, to, i) => {
            m.remove(from);
            m.insert(to.clone(), *i);
        }
    }
}

impl CrashFs {
    pub fn new(seed: u64) -> Arc<CrashFs> {
        Arc::new(CrashFs { st: Mutex::new(State { dirs: BTreeMap::new(), inodes: vec![], ops_left: -1, crashed: false, eio_left: -1, r: Rng::new(seed, 11), ops: 0 }) })
    }

    pub fn set_ops_left(&self, n: i64) {
        self.st.lock().ops_left = n;
    }
    pub fn set_eio_left(&self, n: i64) {
        self.st.lock().eio_left = n;
    }
    pub fn crash_now(&self) {
        self.st.lock().crashed = true;
    }

    /// A new filesystem holding what a power loss now would leave on disk.
    pub fn reboot(&self) -> Arc<CrashFs> {
        let mut st = self.st.lock();
        let seed = st.r.u64();
        let n = CrashFs::new(seed);
        let mut ns = n.st.lock();
        let mut map: HashMap<usize, usize> = HashMap::new();
        let State { dirs, inodes, r, .. } = &mut *st;
        let mut survive = |i: usize, ns: &mut State, r: &mut Rng| -> usize {
            if let Some(&x) = map.get(&i) {
                return x;
            }
            let ino = &inodes[i];
            let mut data = ino.durable.clone();
            let extra = ino.data.len() as i64 - ino.durable.len() as i64;
            if extra > 0 && ino.data.starts_with(&ino.durable) {
                let extra = extra as usize;
                // The unsynced tail: some prefix made it, maybe mangled.
                let mut k = r.int_n(extra + 1);
                if r.int_n(3) == 0 {
                    k = extra; // the size reached the disk, its data pages may not have
                }
                let mut tail = ino.data[ino.durable.len()..ino.durable.len() + k].to_vec();
                match r.int_n(4) {
                    0 => {
                        // an unwritten extent reads as zeros
                        let j0 = r.int_n(tail.len() + 1);
                        for b in &mut tail[j0..] {
                            *b = 0;
                        }
                    }
                    1 => {
                        // a page in the middle did not reach the disk
                        if !tail.is_empty() {
                            let j = r.int_n(tail.len());
                            let e = (j + 4096).min(tail.len());
                            for b in &mut tail[j..e] {
                                *b = r.int_n(256) as u8;
                            }
                        }
                    }
                    _ => {}
                }
                data.extend_from_slice(&tail);
            }
            ns.inodes.push(Inode { durable: data.clone(), data });
            let x = ns.inodes.len() - 1;
            map.insert(i, x);
            x
        };
        for (p, d) in dirs.iter() {
            let mut m = d.durable.clone();
            let k = r.int_n(d.pending.len() + 1);
            for op in &d.pending[..k] {
                apply_op(&mut m, op);
            }
            let mut live = BTreeMap::new();
            for (name, ino) in m {
                live.insert(name, survive(ino, &mut ns, r));
            }
            let nd = ns.dir(p);
            nd.durable = live.clone();
            nd.live = live;
        }
        drop(ns);
        n
    }
}

struct MemFile {
    fs: Arc<CrashFs>,
    ino: usize,
    ro: bool,
}

/// Opening a file needs the Arc: the trait gets &self, so the store holds Arc<CrashFsHandle>.
pub struct CrashFsHandle(pub Arc<CrashFs>);

impl Fs for CrashFsHandle {
    fn mkdir_all(&self, p: &str) -> Result<()> {
        let mut st = self.0.st.lock();
        st.step()?;
        st.dir(p);
        Ok(())
    }
    fn create(&self, p: &str) -> Result<Box<dyn File>> {
        let mut st = self.0.st.lock();
        st.step()?;
        let (d, n) = split(p);
        st.inodes.push(Inode::default());
        let ino = st.inodes.len() - 1;
        let dir = st.dir(&d);
        dir.live.insert(n.clone(), ino);
        dir.pending.push(DirOp::Add(n, ino));
        Ok(Box::new(MemFile { fs: self.0.clone(), ino, ro: false }))
    }
    fn open_append(&self, p: &str) -> Result<Box<dyn File>> {
        let mut st = self.0.st.lock();
        st.step()?;
        let ino = st.lookup(p).ok_or_else(|| not_exist(p))?;
        Ok(Box::new(MemFile { fs: self.0.clone(), ino, ro: false }))
    }
    fn open(&self, p: &str) -> Result<Box<dyn File>> {
        let st = self.0.st.lock();
        if st.crashed {
            return Err(crashed());
        }
        let ino = st.lookup(p).ok_or_else(|| not_exist(p))?;
        Ok(Box::new(MemFile { fs: self.0.clone(), ino, ro: true }))
    }
    fn read_file(&self, p: &str) -> Result<Vec<u8>> {
        let st = self.0.st.lock();
        if st.crashed {
            return Err(crashed());
        }
        let ino = st.lookup(p).ok_or_else(|| not_exist(p))?;
        Ok(st.inodes[ino].data.clone())
    }
    fn rename(&self, from: &str, to: &str) -> Result<()> {
        let mut st = self.0.st.lock();
        st.step()?;
        let (fd, fname) = split(from);
        let (td, tname) = split(to);
        if fd != td {
            return Err(Error::msg("cross-directory rename"));
        }
        let d = st.dir(&fd);
        let ino = d.live.remove(&fname).ok_or_else(|| not_exist(from))?;
        d.live.insert(tname.clone(), ino);
        // one atomic pending step: "add new name, drop old name"
        d.pending.push(DirOp::Rename(fname, tname, ino));
        Ok(())
    }
    fn remove(&self, p: &str) -> Result<()> {
        let mut st = self.0.st.lock();
        st.step()?;
        let (dn, n) = split(p);
        let d = st.dir(&dn);
        if d.live.remove(&n).is_none() {
            return Err(not_exist(p));
        }
        d.pending.push(DirOp::Del(n));
        Ok(())
    }
    fn read_dir(&self, p: &str) -> Result<Vec<String>> {
        let st = self.0.st.lock();
        if st.crashed {
            return Err(crashed());
        }
        let mut out = st.subdirs(p);
        if let Some(d) = st.dirs.get(p) {
            out.extend(d.live.keys().cloned());
        }
        out.sort();
        Ok(out)
    }
    fn sync_dir(&self, p: &str) -> Result<()> {
        let mut st = self.0.st.lock();
        st.step()?;
        let d = st.dir(p);
        let pending = std::mem::take(&mut d.pending);
        for op in &pending {
            apply_op(&mut d.durable, op);
        }
        Ok(())
    }
}

impl File for MemFile {
    fn write(&mut self, b: &[u8]) -> Result<()> {
        let mut st = self.fs.st.lock();
        if self.ro {
            return Err(Error::msg("read-only file"));
        }
        st.step()?;
        st.inodes[self.ino].data.extend_from_slice(b);
        Ok(())
    }
    fn read_at(&self, b: &mut [u8], off: u64) -> Result<()> {
        let st = self.fs.st.lock();
        let d = &st.inodes[self.ino].data;
        let off = off as usize;
        if off > d.len() || d.len() - off < b.len() {
            return Err(Error::Io(std::io::ErrorKind::UnexpectedEof, "short read".into()));
        }
        b.copy_from_slice(&d[off..off + b.len()]);
        Ok(())
    }
    fn sync(&mut self) -> Result<()> {
        let mut st = self.fs.st.lock();
        st.step()?;
        let i = &mut st.inodes[self.ino];
        i.durable = i.data.clone();
        Ok(())
    }
    fn size(&self) -> Result<u64> {
        Ok(self.fs.st.lock().inodes[self.ino].data.len() as u64)
    }
    fn truncate(&mut self, n: u64) -> Result<()> {
        let mut st = self.fs.st.lock();
        st.step()?;
        let d = &mut st.inodes[self.ino].data;
        if n as usize > d.len() {
            return Err(Error::msg("truncate past the end"));
        }
        d.truncate(n as usize);
        Ok(())
    }
}

/// An FsRef for the store.
pub fn fs_ref(c: &Arc<CrashFs>) -> hstore::fs::FsRef {
    Arc::new(CrashFsHandle(c.clone()))
}
