//! The acknowledged-but-not-compacted tail and its merge with a part (Go: mem.go).

use crate::error::{Error, Result};
use crate::event::*;
use crate::part::{compute_edges, dict_from_strings, EdgeTable, StrDict};
use crate::view::{FragTable, Strs, View};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};

/// One (site, UTC day) of the tail, in arrival order.
pub struct MemDay {
    pub site: String,
    pub day: i64,
    pub lsn: Vec<u64>,
    pub ts: Vec<i64>,
    pub typ: Vec<u8>,
    pub user: Vec<Uuid>,
    pub stable: Vec<Uuid>,
    pub cols: [Vec<u32>; NUM_DIMS],
    pub strs: [Vec<Arc<str>>; NUM_DIMS],
    pub idx: [HashMap<Arc<str>, u32>; NUM_DIMS],
}

impl MemDay {
    pub fn new(site: &str, day: i64) -> MemDay {
        let empty: Arc<str> = Arc::from("");
        MemDay {
            site: site.to_string(),
            day,
            lsn: vec![],
            ts: vec![],
            typ: vec![],
            user: vec![],
            stable: vec![],
            cols: Default::default(),
            strs: std::array::from_fn(|_| vec![empty.clone()]),
            idx: std::array::from_fn(|_| HashMap::from([(empty.clone(), 0)])),
        }
    }

    pub fn len(&self) -> usize {
        self.ts.len()
    }

    pub fn is_empty(&self) -> bool {
        self.ts.is_empty()
    }

    pub fn add(&mut self, lsn: u64, e: &Event) {
        self.lsn.push(lsn);
        self.ts.push(e.ts);
        self.typ.push(e.typ);
        self.user.push(e.user);
        self.stable.push(e.stable);
        for i in 0..NUM_DIMS {
            let s = &e.strs[i];
            let c = if s.is_empty() { 0 } else { self.intern(i, s) };
            self.cols[i].push(c);
        }
    }

    #[inline]
    pub fn intern(&mut self, i: usize, s: &str) -> u32 {
        if let Some(&c) = self.idx[i].get(s) {
            return c;
        }
        let c = self.strs[i].len() as u32;
        let a: Arc<str> = Arc::from(s);
        self.idx[i].insert(a.clone(), c);
        self.strs[i].push(a);
        c
    }

    /// Reconstructs row i.
    pub fn event(&self, i: usize) -> Event {
        let mut e = Event { typ: self.typ[i], site: self.site.clone(), ts: self.ts[i], user: self.user[i], stable: self.stable[i], ..Default::default() };
        for d in 0..NUM_DIMS {
            e.strs[d] = self.strs[d][self.cols[d][i] as usize].to_string();
        }
        e
    }

    pub fn snap(&self) -> Arc<MemSnap> {
        self.snap_n(self.ts.len())
    }

    /// A read-only copy of the first n rows (Go shares the slices; Rust copies the prefix).
    pub fn snap_n(&self, n: usize) -> Arc<MemSnap> {
        Arc::new(MemSnap {
            n,
            lsn: self.lsn[..n].to_vec(),
            ts: self.ts[..n].to_vec(),
            typ: self.typ[..n].to_vec(),
            user: self.user[..n].to_vec(),
            stable: self.stable[..n].to_vec(),
            cols: std::array::from_fn(|i| self.cols[i][..n].to_vec()),
            strs: std::array::from_fn(|i| self.strs[i].clone()),
        })
    }

    /// All rows, moving instead of copying (rebuild: the day is done after this).
    pub fn into_snap(self) -> Arc<MemSnap> {
        Arc::new(MemSnap { n: self.ts.len(), lsn: self.lsn, ts: self.ts, typ: self.typ, user: self.user, stable: self.stable, cols: self.cols, strs: self.strs })
    }

    /// How many rows have lsn <= w (LSNs ascend).
    pub fn count_up_to(&self, w: u64) -> usize {
        self.lsn.partition_point(|&l| l <= w)
    }
}

pub struct MemSnap {
    pub n: usize,
    pub lsn: Vec<u64>,
    pub ts: Vec<i64>,
    pub typ: Vec<u8>,
    pub user: Vec<Uuid>,
    pub stable: Vec<Uuid>,
    pub cols: [Vec<u32>; NUM_DIMS],
    pub strs: [Vec<Arc<str>>; NUM_DIMS],
}

pub static VIEW_IDS: AtomicU64 = AtomicU64::new(0);

pub fn next_view_id() -> u64 {
    VIEW_IDS.fetch_add(1, Ordering::Relaxed) + 1
}

struct Plan {
    src: Vec<i32>, // >= 0: base row; < 0: !mem row
    row_user: Vec<u32>,
    users: Arc<Vec<Uuid>>,
}

type Cell<T> = OnceLock<std::result::Result<T, Error>>;

fn get<T: Clone>(c: &Cell<T>, f: impl FnOnce() -> Result<T>) -> Result<T> {
    c.get_or_init(f).clone()
}

/// The pure merge of an optional part with a tail prefix: both what a query reads for days with a
/// tail and what compaction serializes. Columns are materialized lazily.
pub struct MergedView {
    pub id: u64,
    pub day: i64,
    base: Option<View>,
    mem: Arc<MemSnap>,
    plan: Cell<Arc<Plan>>,
    tsv: Cell<Arc<Vec<i64>>>,
    typv: Cell<Arc<Vec<u8>>>,
    frv: Cell<Arc<FragTable>>,
    stv: Cell<(Arc<Vec<u32>>, Arc<Vec<Uuid>>)>,
    dimv: [Cell<(Arc<Vec<u32>>, Strs)>; NUM_DIMS],
    dictv: [Cell<Arc<StrDict>>; NUM_DIMS],
}

impl MergedView {
    pub fn new(day: i64, base: Option<View>, mem: Arc<MemSnap>) -> MergedView {
        MergedView {
            id: next_view_id() | 1 << 63,
            day,
            base,
            mem,
            plan: OnceLock::new(),
            tsv: OnceLock::new(),
            typv: OnceLock::new(),
            frv: OnceLock::new(),
            stv: OnceLock::new(),
            dimv: Default::default(),
            dictv: Default::default(),
        }
    }

    pub fn rows(&self) -> usize {
        self.mem.n + self.base.as_ref().map(|b| b.rows()).unwrap_or(0)
    }

    fn plan(&self) -> Result<Arc<Plan>> {
        get(&self.plan, || {
            let m = &*self.mem;
            let mut order: Vec<i32> = (0..m.n as i32).collect();
            // Stable: equal (user, ts) stay in LSN order.
            order.sort_by(|&a, &b| {
                let (a, b) = (a as usize, b as usize);
                m.user[a].cmp(&m.user[b]).then(m.ts[a].cmp(&m.ts[b]))
            });
            let (b_ts, b_f) = match &self.base {
                Some(b) => (Some(b.ts()?), Some(b.frags()?)),
                None => (None, None),
            };
            let base_n = b_ts.as_ref().map(|t| t.len()).unwrap_or(0);
            let n = base_n + m.n;
            let mut src = Vec::with_capacity(n);
            let mut row_user = Vec::with_capacity(n);
            let mut users: Vec<Uuid> = Vec::new();
            let (mut i, mut j, mut f) = (0usize, 0usize, 0usize);
            let mut emit = |u: Uuid, s: i32, users: &mut Vec<Uuid>| {
                if users.last() != Some(&u) {
                    users.push(u);
                }
                src.push(s);
                row_user.push((users.len() - 1) as u32);
            };
            while i < base_n || j < m.n {
                if i < base_n {
                    let bf = b_f.as_ref().unwrap();
                    while bf.rows[f + 1] as usize <= i {
                        f += 1;
                    }
                }
                let mut use_base = j >= m.n;
                if !use_base && i < base_n {
                    let bf = b_f.as_ref().unwrap();
                    let bu = &bf.users[bf.user[f] as usize];
                    let mo = order[j] as usize;
                    // A tail row always has a higher LSN than any base row: on ties the base goes first.
                    use_base = match bu.cmp(&m.user[mo]) {
                        std::cmp::Ordering::Less => true,
                        std::cmp::Ordering::Equal => b_ts.as_ref().unwrap()[i] <= m.ts[mo],
                        _ => false,
                    };
                }
                if use_base {
                    let bf = b_f.as_ref().unwrap();
                    emit(bf.users[bf.user[f] as usize], i as i32, &mut users);
                    i += 1;
                } else {
                    emit(m.user[order[j] as usize], !order[j], &mut users);
                    j += 1;
                }
            }
            Ok(Arc::new(Plan { src, row_user, users: Arc::new(users) }))
        })
    }

    pub fn ts(&self) -> Result<Arc<Vec<i64>>> {
        get(&self.tsv, || {
            let p = self.plan()?;
            let b = match &self.base {
                Some(b) => Some(b.ts()?),
                None => None,
            };
            let out = p.src.iter().map(|&s| if s >= 0 { b.as_ref().unwrap()[s as usize] } else { self.mem.ts[!s as usize] }).collect();
            Ok(Arc::new(out))
        })
    }

    pub fn typ(&self) -> Result<Arc<Vec<u8>>> {
        get(&self.typv, || {
            let p = self.plan()?;
            let b = match &self.base {
                Some(b) => Some(b.typ()?),
                None => None,
            };
            let out = p.src.iter().map(|&s| if s >= 0 { b.as_ref().unwrap()[s as usize] } else { self.mem.typ[!s as usize] }).collect();
            Ok(Arc::new(out))
        })
    }

    pub fn frags(&self) -> Result<Arc<FragTable>> {
        get(&self.frv, || {
            let p = self.plan()?;
            let ts = self.ts()?;
            let typ = self.typ()?;
            let (path, _) = self.dim(DIM_PATH)?;
            Ok(Arc::new(compute_frags(&p.row_user, p.users.clone(), &ts, &typ, &path)))
        })
    }

    pub fn stable(&self) -> Result<(Arc<Vec<u32>>, Arc<Vec<Uuid>>)> {
        get(&self.stv, || {
            let p = self.plan()?;
            let (bc, bd) = match &self.base {
                Some(b) => {
                    let (c, d) = b.stable()?;
                    (Some(c), Some(d))
                }
                None => (None, None),
            };
            let mut dict: Vec<Uuid> = Vec::with_capacity(bd.as_ref().map(|d| d.len()).unwrap_or(0) + 16);
            dict.push(ZERO_UUID);
            if let Some(bd) = &bd {
                dict.extend_from_slice(bd);
            }
            dict.extend_from_slice(&self.mem.stable);
            dict.sort_unstable();
            dict.dedup();
            let code = |u: &Uuid| dict.binary_search(u).unwrap() as u32;
            let bm: Vec<u32> = bd.as_ref().map(|bd| bd.iter().map(code).collect()).unwrap_or_default();
            let out = p
                .src
                .iter()
                .map(|&s| if s >= 0 { bm[bc.as_ref().unwrap()[s as usize] as usize] } else { code(&self.mem.stable[!s as usize]) })
                .collect();
            Ok((Arc::new(out), Arc::new(dict)))
        })
    }

    pub fn dim(&self, i: usize) -> Result<(Arc<Vec<u32>>, Strs)> {
        get(&self.dimv[i], || {
            let p = self.plan()?;
            let (bc, bd) = match &self.base {
                Some(b) => {
                    let (c, d) = b.dim(i)?;
                    (Some(c), d)
                }
                None => (None, Arc::new(vec![])),
            };
            // Only strings used by rows of this prefix enter the dictionary.
            let mc = &self.mem.cols[i];
            let ms = &self.mem.strs[i];
            let mut used = vec![false; ms.len()];
            used[0] = true;
            for &c in mc {
                used[c as usize] = true;
            }
            let mut m_order: Vec<usize> = (0..ms.len()).filter(|&c| used[c]).collect();
            m_order.sort_by(|&a, &b| ms[a].as_bytes().cmp(ms[b].as_bytes()));
            let mut dict: Vec<Arc<str>> = Vec::with_capacity(bd.len() + 8);
            let mut bm = vec![0u32; bd.len()];
            let mut mm = vec![0u32; ms.len()];
            let (mut a, mut b) = (0usize, 0usize);
            if bd.is_empty() {
                dict.push(Arc::from(""));
            }
            while a < bd.len() || b < m_order.len() {
                if b >= m_order.len() || (a < bd.len() && bd[a].as_bytes() < ms[m_order[b]].as_bytes()) {
                    bm[a] = dict.len() as u32;
                    dict.push(bd[a].clone());
                    a += 1;
                } else if a >= bd.len() || ms[m_order[b]].as_bytes() < bd[a].as_bytes() {
                    if ms[m_order[b]].is_empty() {
                        mm[m_order[b]] = 0;
                        b += 1;
                        continue;
                    }
                    mm[m_order[b]] = dict.len() as u32;
                    dict.push(ms[m_order[b]].clone());
                    b += 1;
                } else {
                    bm[a] = dict.len() as u32;
                    mm[m_order[b]] = dict.len() as u32;
                    dict.push(bd[a].clone());
                    a += 1;
                    b += 1;
                }
            }
            let out = p.src.iter().map(|&s| if s >= 0 { bm[bc.as_ref().unwrap()[s as usize] as usize] } else { mm[mc[!s as usize] as usize] }).collect();
            Ok((Arc::new(out), Arc::new(dict)))
        })
    }

    pub fn dict(&self, i: usize) -> Result<Arc<StrDict>> {
        get(&self.dictv[i], || {
            let (_, d) = self.dim(i)?;
            Ok(Arc::new(dict_from_strings(&d)))
        })
    }

    pub fn edges(&self) -> Result<Arc<EdgeTable>> {
        let ft = self.frags()?;
        Ok(Arc::new(compute_edges(&ft, self.day)))
    }

    pub fn num_users(&self) -> Result<usize> {
        Ok(self.plan()?.users.len())
    }

    pub fn users(&self) -> Result<Arc<Vec<Uuid>>> {
        Ok(self.plan()?.users.clone())
    }
}

/// Derives session fragments. Rows must be ordered by (user, ts, lsn).
pub fn compute_frags(row_user: &[u32], users: Arc<Vec<Uuid>>, ts: &[i64], typ: &[u8], path: &[u32]) -> FragTable {
    let mut t = FragTable { users, ..Default::default() };
    for r in 0..ts.len() {
        if r == 0 || row_user[r] != row_user[r - 1] || ts[r] - ts[r - 1] > GAP_US {
            t.rows.push(r as u32);
            t.user.push(row_user[r]);
            t.first.push(ts[r]);
            t.last.push(ts[r]);
            t.pv.push(0);
            t.entry.push(0);
            t.exit.push(0);
        }
        let f = t.user.len() - 1;
        t.last[f] = ts[r];
        if typ[r] == TYPE_PAGEVIEW {
            if t.pv[f] == 0 {
                t.entry[f] = path[r];
            }
            t.exit[f] = path[r];
            t.pv[f] += 1;
        }
    }
    t.rows.push(ts.len() as u32);
    t
}
