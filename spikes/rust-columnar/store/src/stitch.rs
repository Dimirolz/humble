//! Stitching links session fragments across UTC midnight (Go: stitch.go). A fragment depends only
//! on its day's events; whole-session attributes are computed on read from the edge fragments.

use crate::error::Result;
use crate::event::{DIM_PATH, GAP_US};
use crate::part::{EdgeTable, EDGE_FIRST, EDGE_LAST};
use crate::view::View;
use std::collections::HashMap;
use std::sync::Arc;

#[derive(Clone, Debug)]
pub struct ChainAttr {
    pub first: i64,
    pub last: i64,
    pub pv: i64,
    pub entry: Arc<[u8]>,
    pub exit: Arc<[u8]>,
}

/// A view's stitched fragments, sorted by fragment: all others are whole sessions.
#[derive(Default, Debug)]
pub struct ViewChains {
    pub frag: Vec<i32>,
    pub chain: Vec<i32>,
}

#[derive(Default)]
pub struct Stitch {
    pub sig: Vec<u64>,
    pub chains: Vec<ChainAttr>,
    pub chain_of: HashMap<u64, ViewChains>,
}

pub fn link_days(a: &EdgeTable, b: &EdgeTable) -> Vec<(i32, i32)> {
    let mut out = vec![];
    let (mut ia, mut ib) = (0, 0);
    while ia < a.n() && ib < b.n() {
        if a.flags[ia] & EDGE_LAST == 0 {
            ia += 1;
            continue;
        }
        if b.flags[ib] & EDGE_FIRST == 0 {
            ib += 1;
            continue;
        }
        match a.user[ia].cmp(&b.user[ib]) {
            std::cmp::Ordering::Less => ia += 1,
            std::cmp::Ordering::Greater => ib += 1,
            std::cmp::Ordering::Equal => {
                if b.first[ib] - a.last[ia] <= GAP_US {
                    out.push((ia as i32, ib as i32));
                }
                ia += 1;
                ib += 1;
            }
        }
    }
    out
}

/// Folds the links of a site's days (ascending by day) into chains, two adjacent days at a time.
pub fn build_stitch(views: &[View]) -> Result<Stitch> {
    let mut st = Stitch { sig: views.iter().map(|v| v.id()).collect(), ..Default::default() };
    let mut intern: HashMap<Vec<u8>, Arc<[u8]>> = HashMap::new();
    let mut inn = |s: &[u8]| -> Arc<[u8]> {
        if let Some(x) = intern.get(s) {
            return x.clone();
        }
        let x: Arc<[u8]> = Arc::from(s);
        intern.insert(s.to_vec(), x.clone());
        x
    };
    type DayChains = HashMap<i32, i32>;
    let finish = |st: &mut Stitch, v: &View, m: &DayChains| {
        if m.is_empty() {
            return;
        }
        let mut frags: Vec<i32> = m.keys().copied().collect();
        frags.sort_unstable();
        let chain = frags.iter().map(|f| m[f]).collect();
        st.chain_of.insert(v.id(), ViewChains { frag: frags, chain });
    };
    let mut prev: Option<(&View, Arc<EdgeTable>, Arc<crate::part::StrDict>)> = None;
    let mut pm = DayChains::new();
    for v in views {
        let e = v.edges()?;
        let d = v.dict(DIM_PATH)?;
        let mut cm = DayChains::new();
        if let Some((pv, pe, pd)) = &prev {
            if v.day() == pv.day() + 1 {
                for (ia, ib) in link_days(pe, &e) {
                    let (ia, ib) = (ia as usize, ib as usize);
                    let (fa, fb) = (pe.frag[ia], e.frag[ib]);
                    let id = match pm.get(&fa) {
                        Some(&id) => id,
                        None => {
                            let id = st.chains.len() as i32;
                            st.chains.push(ChainAttr {
                                first: pe.first[ia],
                                last: pe.last[ia],
                                pv: pe.pv[ia] as i64,
                                entry: inn(pd.get(pe.entry[ia] as usize)),
                                exit: inn(pd.get(pe.exit[ia] as usize)),
                            });
                            pm.insert(fa, id);
                            id
                        }
                    };
                    cm.insert(fb, id);
                    let c = &mut st.chains[id as usize];
                    c.last = e.last[ib];
                    if e.pv[ib] > 0 {
                        if c.pv == 0 {
                            c.entry = inn(d.get(e.entry[ib] as usize));
                        }
                        c.exit = inn(d.get(e.exit[ib] as usize));
                    }
                    c.pv += e.pv[ib] as i64;
                }
            }
            finish(&mut st, pv, &pm);
        }
        prev = Some((v, e, d));
        pm = cm;
    }
    if let Some((pv, _, _)) = &prev {
        finish(&mut st, pv, &pm);
    }
    Ok(st)
}
