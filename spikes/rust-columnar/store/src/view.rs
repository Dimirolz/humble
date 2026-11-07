//! The read interface shared by part files and part+tail merges (Go: the dayView interface,
//! fragTable, block, needSet, blockBuf, fullBlocks).

use crate::error::Result;
use crate::event::{Uuid, NUM_DIMS};
use crate::mem::MergedView;
use crate::part::{EdgeTable, Part, StrDict};
use std::cell::RefCell;
use std::sync::Arc;

/// Session fragments: maximal runs of a user's events within a day with gaps of at most 30 minutes.
#[derive(Clone, Debug, Default)]
pub struct FragTable {
    pub rows: Vec<u32>, // nf+1
    pub user: Vec<u32>,
    pub users: Arc<Vec<Uuid>>,
    pub first: Vec<i64>,
    pub last: Vec<i64>,
    pub pv: Vec<u32>,
    pub entry: Vec<u32>,
    pub exit: Vec<u32>,
}

impl FragTable {
    pub fn n(&self) -> usize {
        self.user.len()
    }
}

pub type Strs = Arc<Vec<Arc<str>>>;

/// The `pre` hook of a needed-column set: gets the pre-decoded dimension columns and the row
/// count, leaves the matching rows in sel, and says whether the block has any.
pub type PreFn<'a> = &'a (dyn Fn(&[&[u32]; NUM_DIMS], usize, &mut Vec<u32>) -> bool + Sync);

#[derive(Clone, Copy, Default)]
pub struct NeedSet<'a> {
    pub ts: bool,
    pub typ: bool,
    pub user: bool,
    pub first_last: bool,
    pub pv: bool,
    pub entry: bool,
    pub exit: bool,
    pub stable: bool,
    pub dims: u32,
    pub pre_dims: u32,
    pub pre: Option<PreFn<'a>>,
}

impl NeedSet<'_> {
    pub fn dim(&mut self, i: usize) {
        self.dims |= 1 << i;
    }
}

/// One decoded run of whole fragments. Only the columns asked for are set (others are empty).
pub struct Block<'a> {
    pub sel: &'a [u32],
    pub rows: usize,
    pub nf: usize,
    pub first_frag: usize,
    pub frows: &'a [u32],
    pub fuser: &'a [u32],
    pub ffirst: &'a [i64],
    pub flast: &'a [i64],
    pub fpv: &'a [u32],
    pub fentry: &'a [u32],
    pub fexit: &'a [u32],
    pub ts: &'a [i64],
    pub typ: &'a [u32],
    pub stable: &'a [u32],
    pub dims: [&'a [u32]; NUM_DIMS],
}

pub const NUM_BLOCK_COLS: usize = 10 + NUM_DIMS;

/// The reusable memory of one worker's block.
#[derive(Default)]
pub struct BlockBuf {
    pub raw: Vec<u8>,
    pub dec: Vec<u8>,
    pub u32: [Vec<u32>; NUM_BLOCK_COLS],
    pub frows: Vec<u32>,
    pub tmp: Vec<u32>,
    pub u64a: Vec<u64>,
    pub u64b: Vec<u64>,
    pub first: Vec<i64>,
    pub last: Vec<i64>,
    pub ts: Vec<i64>,
    pub sel: Vec<u32>,
}

thread_local! {
    static BLOCK_POOL: RefCell<Vec<Box<BlockBuf>>> = const { RefCell::new(Vec::new()) };
}

/// A pooled block buffer, returned on drop (Go: blockPool). At most two per thread are kept.
pub struct PooledBuf(Option<Box<BlockBuf>>);

impl PooledBuf {
    pub fn get() -> PooledBuf {
        let b = BLOCK_POOL.with(|p| p.borrow_mut().pop()).unwrap_or_default();
        PooledBuf(Some(b))
    }
}

impl std::ops::Deref for PooledBuf {
    type Target = BlockBuf;
    fn deref(&self) -> &BlockBuf {
        self.0.as_ref().unwrap()
    }
}
impl std::ops::DerefMut for PooledBuf {
    fn deref_mut(&mut self) -> &mut BlockBuf {
        self.0.as_mut().unwrap()
    }
}
impl Drop for PooledBuf {
    fn drop(&mut self) {
        if let Some(b) = self.0.take() {
            BLOCK_POOL.with(|p| {
                let mut p = p.borrow_mut();
                if p.len() < 2 {
                    p.push(b)
                }
            });
        }
    }
}

#[inline]
pub fn grow<T: Default + Clone>(v: &mut Vec<T>, n: usize) {
    if v.capacity() < n {
        *v = Vec::with_capacity(n + n / 4);
    }
    // Contents are overwritten by the caller; resize only initializes new slots.
    if v.len() < n {
        v.resize(n, T::default());
    } else {
        v.truncate(n);
    }
}

/// A day of a site as queries see it: a part file, or a part merged with the tail.
#[derive(Clone)]
pub enum View {
    Part(Arc<Part>),
    Merged(Arc<MergedView>),
}

impl View {
    pub fn id(&self) -> u64 {
        match self {
            View::Part(p) => p.id,
            View::Merged(m) => m.id,
        }
    }
    pub fn day(&self) -> i64 {
        match self {
            View::Part(p) => p.day,
            View::Merged(m) => m.day,
        }
    }
    pub fn rows(&self) -> usize {
        match self {
            View::Part(p) => p.rows,
            View::Merged(m) => m.rows(),
        }
    }
    pub fn as_part(&self) -> Option<&Arc<Part>> {
        match self {
            View::Part(p) => Some(p),
            _ => None,
        }
    }
    pub fn ts(&self) -> Result<Arc<Vec<i64>>> {
        match self {
            View::Part(p) => p.ts_all().map(Arc::new),
            View::Merged(m) => m.ts(),
        }
    }
    pub fn typ(&self) -> Result<Arc<Vec<u8>>> {
        match self {
            View::Part(p) => p.typ_all().map(Arc::new),
            View::Merged(m) => m.typ(),
        }
    }
    pub fn frags(&self) -> Result<Arc<FragTable>> {
        match self {
            View::Part(p) => p.frags_all().map(Arc::new),
            View::Merged(m) => m.frags(),
        }
    }
    pub fn stable(&self) -> Result<(Arc<Vec<u32>>, Arc<Vec<Uuid>>)> {
        match self {
            View::Part(p) => p.stable_all(),
            View::Merged(m) => m.stable(),
        }
    }
    pub fn dim(&self, i: usize) -> Result<(Arc<Vec<u32>>, Strs)> {
        match self {
            View::Part(p) => p.dim_all(i),
            View::Merged(m) => m.dim(i),
        }
    }
    pub fn dict(&self, i: usize) -> Result<Arc<StrDict>> {
        match self {
            View::Part(p) => p.dict(i),
            View::Merged(m) => m.dict(i),
        }
    }
    pub fn blocks(&self, need: &NeedSet, f: &mut dyn FnMut(&Block) -> Result<()>) -> Result<()> {
        match self {
            View::Part(p) => p.blocks(need, f),
            View::Merged(_) => full_blocks(self, need, f),
        }
    }
    pub fn edges(&self) -> Result<Arc<EdgeTable>> {
        match self {
            View::Part(p) => p.edges(),
            View::Merged(m) => m.edges(),
        }
    }
    pub fn num_users(&self) -> Result<usize> {
        match self {
            View::Part(p) => Ok(p.v3.n_users),
            View::Merged(m) => m.num_users(),
        }
    }
    pub fn user_chunks(&self) -> Result<usize> {
        match self {
            View::Part(p) => Ok(p.v3.n_chunks),
            View::Merged(_) => Ok(1),
        }
    }
    pub fn user_chunk(&self, i: usize) -> Result<Arc<Vec<Uuid>>> {
        match self {
            View::Part(p) => p.user_chunk(i).map(Arc::new),
            View::Merged(m) => m.users(),
        }
    }
    pub fn stable_dict(&self) -> Result<Arc<Vec<Uuid>>> {
        match self {
            View::Part(p) => p.stable_dict().map(Arc::new),
            View::Merged(m) => Ok(m.stable()?.1),
        }
    }
}

/// A view with materialized columns presented as a single block.
pub fn full_blocks(v: &View, need: &NeedSet, f: &mut dyn FnMut(&Block) -> Result<()>) -> Result<()> {
    let ft = v.frags()?;
    let ts = if need.ts { Some(v.ts()?) } else { None };
    let mut buf = PooledBuf::get();
    let BlockBuf { tmp, sel, .. } = &mut *buf;
    if need.typ {
        let typ = v.typ()?;
        grow(tmp, typ.len());
        for (o, &t) in tmp.iter_mut().zip(typ.iter()) {
            *o = t as u32;
        }
    }
    let stable = if need.stable { Some(v.stable()?.0) } else { None };
    let mut dimv: Vec<Option<Arc<Vec<u32>>>> = vec![None; NUM_DIMS];
    for (i, d) in dimv.iter_mut().enumerate() {
        if need.dims & (1 << i) != 0 {
            *d = Some(v.dim(i)?.0);
        }
    }
    let rows = v.rows();
    if rows == 0 {
        return Ok(());
    }
    let mut dims: [&[u32]; NUM_DIMS] = [&[]; NUM_DIMS];
    for i in 0..NUM_DIMS {
        if let Some(d) = &dimv[i] {
            dims[i] = d;
        }
    }
    let mut has_sel = false;
    if let Some(pre) = need.pre {
        if !pre(&dims, rows, sel) {
            return Ok(());
        }
        has_sel = true;
    }
    let b = Block {
        sel: if has_sel { sel } else { &[] },
        rows,
        nf: ft.n(),
        first_frag: 0,
        frows: &ft.rows,
        fuser: &ft.user,
        ffirst: &ft.first,
        flast: &ft.last,
        fpv: &ft.pv,
        fentry: &ft.entry,
        fexit: &ft.exit,
        ts: ts.as_deref().map(|v| v.as_slice()).unwrap_or(&[]),
        typ: if need.typ { tmp } else { &[] },
        stable: stable.as_deref().map(|v| v.as_slice()).unwrap_or(&[]),
        dims,
    };
    f(&b)
}
