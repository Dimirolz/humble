//! A second storage for the tests: a remote database as stateless functions see it. Nothing is cheap, nothing is kept
//! between requests, any number of instances work at once, and any operation can fail before or after it took effect.
use hbapp::store::{Entry, NewRec, Op, Rec, Replies, Reply, Snapshot, Store, Ver};
use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::sync::Arc;

pub struct Rng(pub u64);
impl Rng {
    pub fn below(&mut self, n: usize) -> usize {
        // splitmix64
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        ((z ^ (z >> 31)) % n as u64) as usize
    }
}

type Bytes = Arc<[u8]>;
#[derive(Default)]
struct Db {
    /// site -> (version, bytes)
    manifests: BTreeMap<String, (Ver, Bytes)>,
    /// site -> (records with the time they came, next id)
    logs: BTreeMap<String, (Vec<(Arc<Rec>, i64)>, i64)>,
    /// documents and objects with the time they were stored
    docs: BTreeMap<String, (Ver, Bytes, i64)>,
    versions: u64,
}
#[derive(Default)]
pub struct Mem {
    db: RefCell<Db>,
    pub now: Cell<i64>,
    /// of 1000 operations so many fail
    pub faults: Cell<usize>,
    rng: RefCell<Option<Rng>>,
    /// Commit and Swap that came second
    pub lost: Cell<usize>,
    /// bytes read from objects
    pub read: Cell<usize>,
}
#[allow(dead_code)] // the example uses less of it than the tests
impl Mem {
    pub fn seeded(seed: u64) -> Mem {
        Mem { rng: RefCell::new(Some(Rng(seed))), ..Mem::default() }
    }
    pub fn keys(&self, part: &str) -> Vec<String> {
        self.db.borrow().docs.keys().filter(|k| k.contains(part)).cloned().collect()
    }
    pub fn get(&self, key: &str) -> Option<Bytes> {
        self.db.borrow().docs.get(key).map(|d| d.1.clone())
    }
    pub fn manifest(&self, site: &str) -> Option<Bytes> {
        self.db.borrow().manifests.get(site).map(|m| m.1.clone())
    }
    pub fn log_len(&self, site: &str) -> usize {
        self.db.borrow().logs.get(site).map_or(0, |l| l.0.len())
    }
    /// one operation, which may fail before or after it took effect
    pub fn one(&self, op: Op) -> Result<Reply, String> {
        let dice = |n| self.rng.borrow_mut().as_mut().map_or(1, |r| r.below(n));
        if self.faults.get() > 0 && dice(1000) < self.faults.get() {
            if dice(2) == 0 {
                let _ = self.apply(op);
            }
            return Err("the connection was lost".into());
        }
        self.apply(op)
    }
    fn apply(&self, op: Op) -> Result<Reply, String> {
        let db = &mut *self.db.borrow_mut();
        let now = self.now.get();
        db.versions += 1;
        let ver = format!("v{}", db.versions);
        let won = |x: bool| {
            self.lost.set(self.lost.get() + !x as usize);
            Reply::Swapped(x)
        };
        Ok(match op {
            Op::Snapshot { site } => {
                let l = db.logs.get(&site);
                Reply::Snapshot(Snapshot { manifest: db.manifests.get(&site).cloned(), tail: l.map_or(vec![], |l| l.0.iter().map(|r| r.0.clone()).collect()), since: l.and_then(|l| l.0.first()).map_or(0, |r| r.1) })
            }
            Op::Append { site, recs, .. } => {
                let l = db.logs.entry(site).or_insert((vec![], 1));
                for NewRec { kind, data, .. } in recs {
                    l.0.push((Arc::new(Rec { id: l.1, kind, data }), now));
                    l.1 += 3; // sequences have gaps
                }
                Reply::Done
            }
            Op::Commit { site, expect, manifest, log_pos } => {
                let ok = db.manifests.get(&site).map(|m| &m.0) == expect.as_ref();
                if ok {
                    db.manifests.insert(site.clone(), (ver, manifest.into()));
                    if let Some(l) = db.logs.get_mut(&site) {
                        l.0.retain(|r| r.0.id > log_pos);
                    }
                }
                won(ok)
            }
            Op::Doc { key } => Reply::Doc(db.docs.get(&key).map(|d| (d.0.clone(), d.1.clone()))),
            Op::Swap { key, expect, data } => {
                let ok = db.docs.get(&key).map(|m| &m.0) == expect.as_ref();
                if ok {
                    db.docs.insert(key, (ver, data.into(), now));
                }
                won(ok)
            }
            Op::Read { key, ranges } => {
                let b = &db.docs.get(&key).ok_or("not there")?.1;
                let got = if ranges.is_empty() { vec![b.to_vec()] } else { ranges.iter().map(|(at, n)| b[*at as usize..(at + n) as usize].to_vec()).collect() };
                self.read.set(self.read.get() + got.iter().map(Vec::len).sum::<usize>());
                Reply::Bytes(got)
            }
            Op::Put { key, data } => {
                assert!(db.docs.insert(key.clone(), (ver, data.into(), now)).is_none(), "{key} was used before");
                Reply::Done
            }
            Op::Delete { keys, .. } => {
                keys.iter().for_each(|k| drop(db.docs.remove(k)));
                Reply::Done
            }
            Op::List { prefix } => Reply::List(db.docs.iter().filter(|d| d.0.starts_with(&prefix)).map(|(k, d)| Entry { key: k.clone(), size: d.1.len() as u64, age: now - d.2 }).collect()),
        })
    }
}
impl Store for Mem {
    fn run(&self, ops: Vec<Op>) -> Replies {
        ops.into_iter().map(|o| self.one(o)).collect()
    }
}
