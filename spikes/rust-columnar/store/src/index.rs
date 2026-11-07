//! Dense site-wide user numbering (Go: index.go): a k-way merge of the sorted per-day id lists.

use crate::error::{Error, Result};
use crate::event::Uuid;
use crate::view::View;
use std::collections::HashMap;
use std::sync::Arc;

pub struct DenseIndex {
    pub sig: Vec<u64>,
    pub n: usize,
    pub maps: HashMap<u64, Vec<u32>>, // view id -> day code -> dense number
}

impl DenseIndex {
    pub fn size(&self) -> usize {
        64 + self.maps.values().map(|m| 4 * m.len() + 64).sum::<usize>()
    }
}

pub type ChunkFn<'a> = Box<dyn Fn(usize) -> Result<Arc<Vec<Uuid>>> + 'a>;

/// One day's sorted id list, read chunk by chunk.
pub struct IdSource<'a> {
    pub id: u64,
    pub n: usize,
    pub chunks: usize,
    pub chunk: ChunkFn<'a>,
}

struct Cursor {
    key: u128,
    view: usize,
    code: u32,
    chunk: usize,
    pos: usize,
    buf: Arc<Vec<Uuid>>,
}

impl Cursor {
    fn advance(&mut self, src: &IdSource) -> Result<bool> {
        self.pos = self.pos.wrapping_add(1);
        self.code = self.code.wrapping_add(1);
        while self.pos >= self.buf.len() {
            self.chunk = self.chunk.wrapping_add(1);
            if self.chunk >= src.chunks {
                return Ok(false);
            }
            self.buf = (src.chunk)(self.chunk)?;
            self.pos = 0;
        }
        self.key = u128::from_be_bytes(self.buf[self.pos]);
        Ok(true)
    }
}

fn sift_down(h: &mut [Cursor], mut i: usize) {
    let n = h.len();
    loop {
        let l = 2 * i + 1;
        if l >= n {
            return;
        }
        let mut j = l;
        if l + 1 < n && h[l + 1].key < h[l].key {
            j = l + 1;
        }
        if h[j].key >= h[i].key {
            return;
        }
        h.swap(i, j);
        i = j;
    }
}

pub fn build_index(srcs: &[IdSource], sig: Vec<u64>) -> Result<DenseIndex> {
    let mut maps: Vec<Vec<u32>> = srcs.iter().map(|s| vec![0u32; s.n]).collect();
    let mut h: Vec<Cursor> = Vec::with_capacity(srcs.len());
    for (i, s) in srcs.iter().enumerate() {
        if s.chunks == 0 {
            continue;
        }
        let mut c = Cursor { key: 0, view: i, code: u32::MAX, chunk: usize::MAX, pos: usize::MAX, buf: Arc::new(vec![]) };
        if c.advance(s)? {
            h.push(c);
        }
    }
    for i in (0..h.len() / 2).rev() {
        sift_down(&mut h, i);
    }
    let mut n: i64 = -1;
    let mut prev = 0u128;
    while !h.is_empty() {
        let c = &mut h[0];
        if n < 0 || c.key != prev {
            n += 1;
            prev = c.key;
        }
        let m = &mut maps[c.view];
        if c.code as usize >= m.len() {
            return Err(Error::part("dense index: more ids than the view has users"));
        }
        m[c.code as usize] = n as u32;
        if c.advance(&srcs[c.view])? {
            sift_down(&mut h, 0);
        } else {
            let last = h.len() - 1;
            h.swap(0, last);
            h.pop();
            sift_down(&mut h, 0);
        }
    }
    let mut out = HashMap::with_capacity(srcs.len());
    for (s, m) in srcs.iter().zip(maps) {
        out.insert(s.id, m);
    }
    Ok(DenseIndex { sig, n: (n + 1) as usize, maps: out })
}

pub const MAX_ADHOC_DAYS: usize = 3;
pub const INDEX_BUDGET: usize = 64 << 20;

pub fn view_sig(views: &[View]) -> Vec<u64> {
    views.iter().map(|v| v.id()).collect()
}

pub fn user_sources(views: &[View]) -> Result<Vec<IdSource<'_>>> {
    let mut out = Vec::with_capacity(views.len());
    for v in views {
        out.push(IdSource { id: v.id(), n: v.num_users()?, chunks: v.user_chunks()?, chunk: Box::new(move |i| v.user_chunk(i)) });
    }
    Ok(out)
}

pub fn stable_sources(views: &[View]) -> Result<Vec<IdSource<'_>>> {
    let mut out = Vec::with_capacity(views.len());
    for v in views {
        let d = v.stable_dict()?;
        out.push(IdSource { id: v.id(), n: d.len(), chunks: 1, chunk: Box::new(move |_| Ok(d.clone())) });
    }
    Ok(out)
}
