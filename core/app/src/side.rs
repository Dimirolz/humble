//! What is not an event: page titles, dropped bots, AI agents. The log has it first, then one table per month (and one
//! for all titles); reading adds the log's tail to the tables.
use crate::js::J;
use crate::obj;
use crate::site::kind;
use crate::store::Rec;
use crate::time::{day_num, month_of, month_start};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

pub const SLOT_US: i64 = 900_000_000;
pub const SLOTS_PER_DAY: i64 = 96;

/// strings as small numbers
#[derive(Default, Clone)]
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

/// the counters of one month, or of the log's tail
#[derive(Default, Clone)]
pub struct Counts {
    names: Names,
    /// (slot, reason) -> hits
    drops: BTreeMap<(i64, u32), i64>,
    /// (slot, agent, 0 page | 1 event, path or event name) -> hits
    hits: BTreeMap<(i64, u32, u8, u32), i64>,
    /// (UTC day, agent, visitor hash) -> slot of the first hit
    seen: BTreeMap<(i64, u32, u64), i64>,
}
/// the month of a counter's record
pub fn month_of_rec(r: &Rec) -> Option<String> {
    let slot = J::parse(&r.data).ok()?.arr()?.first()?.num()? as i64;
    [kind::DROP, kind::AGENT, kind::AGENT_VISITOR].contains(&r.kind).then(|| month_of(slot.div_euclid(SLOTS_PER_DAY)))
}
impl Counts {
    pub fn apply(&mut self, kind_: u8, data: &[u8], times: u32) {
        if let Ok(j) = J::parse(data) {
            self.row(kind_, &j, times as i64);
        }
    }
    fn row(&mut self, kind_: u8, j: &J, times: i64) {
        let a = j.arr().unwrap_or(&[]);
        let s = |i: usize| a.get(i).and_then(J::str).unwrap_or("");
        let n = |i: usize| a.get(i).and_then(J::num).unwrap_or(0.0) as i64;
        match kind_ {
            kind::DROP => *self.drops.entry((n(0), self.names.id(s(1)))).or_default() += times,
            kind::AGENT => *self.hits.entry((n(0), self.names.id(s(1)), n(2) as u8, self.names.id(s(3)))).or_default() += times,
            kind::AGENT_VISITOR => drop(self.seen.entry((n(1), self.names.id(s(2)), u64::from_str_radix(s(3), 16).unwrap_or(0))).or_insert(n(0))),
            _ => {}
        }
    }
    pub fn text(&self) -> String {
        let nm = |i: &u32| J::from(&self.names.v[*i as usize]);
        obj! {
            "drops": self.drops.iter().map(|((s, r), n)| J::Arr(vec![J::from(*s), nm(r), J::from(*n)])).collect::<Vec<_>>(),
            "agents": self.hits.iter().map(|((s, a, k, key), n)| J::Arr(vec![J::from(*s), nm(a), J::from(*k as i64), nm(key), J::from(*n)])).collect::<Vec<_>>(),
            "visitors": self.seen.iter().map(|((d, a, h), s)| J::Arr(vec![J::from(*s), J::from(*d), nm(a), J::from(format!("{h:016x}"))])).collect::<Vec<_>>(),
        }
        .to_string()
    }
    pub fn read(t: &J) -> Counts {
        let mut c = Counts::default();
        for (k, f, count) in [(kind::DROP, "drops", 2), (kind::AGENT, "agents", 4), (kind::AGENT_VISITOR, "visitors", 9)] {
            for r in t.list(f) {
                c.row(k, r, r.arr().and_then(|a| a.get(count)?.num()).unwrap_or(1.0) as i64);
            }
        }
        c
    }
    /// the newest slot with a count
    pub fn newest(&self) -> Option<i64> {
        self.drops.keys().next_back().map(|k| k.0).into_iter().chain(self.hits.keys().next_back().map(|k| k.0)).max()
    }
    fn has_seen(&self, day: i64, agent: &str, h: u64) -> bool {
        self.names.m.get(agent).is_some_and(|a| self.seen.contains_key(&(day, *a, h)))
    }
}
/// the first slot after a month
pub fn month_end(m: &str) -> i64 {
    day_num(&month_start(&format!("{m}-01"), 1)) * SLOTS_PER_DAY
}

/// the tables of some months and the log's tail after them
#[derive(Default)]
pub struct Side {
    parts: Vec<Arc<Counts>>,
}
impl Side {
    pub fn new(mut tables: Vec<Arc<Counts>>, tail: &[Arc<Rec>]) -> Side {
        let mut t = Counts::default();
        tail.iter().for_each(|r| t.apply(r.kind, &r.data, r.n));
        let Counts { names, seen, .. } = &mut t;
        // a visitor counts in the slot of the first hit: the tables are older
        seen.retain(|(d, a, h), _| !tables.iter().any(|m| m.has_seen(*d, &names.v[*a as usize], *h)));
        tables.push(Arc::new(t));
        Side { parts: tables }
    }
    /// adds up by name what each part has by number
    fn sum<T: Default>(&self, part: impl Fn(&Counts) -> BTreeMap<u32, T>, add: impl Fn(&mut T, T)) -> BTreeMap<&str, T> {
        let mut m: BTreeMap<&str, T> = BTreeMap::new();
        for p in &self.parts {
            for (i, t) in part(p) {
                add(m.entry(&p.names.v[i as usize]).or_default(), t);
            }
        }
        m
    }
    /// dropped hits by reason in slots [a, b)
    pub fn dropped(&self, a: i64, b: i64) -> BTreeMap<&str, i64> {
        self.sum(|p| {
            let mut m = BTreeMap::new();
            p.drops.range((a, 0)..(b.max(a), 0)).for_each(|(k, n)| *m.entry(k.1).or_default() += n);
            m
        }, |x, n| *x += n)
    }
    /// agent -> (page hits, events) in slots [a, b), of one stored path or all
    pub fn agent_hits(&self, a: i64, b: i64, path: Option<&str>) -> BTreeMap<&str, (i64, i64)> {
        self.sum(|p| {
            let only = path.map(|x| p.names.m.get(x));
            let mut m: BTreeMap<u32, (i64, i64)> = BTreeMap::new();
            for ((_, ag, k, key), n) in p.hits.range((a, 0, 0, 0)..(b.max(a), 0, 0, 0)) {
                if only.is_some_and(|p| *k != 0 || p != Some(key)) {
                    continue;
                }
                let e = m.entry(*ag).or_default();
                *(if *k == 0 { &mut e.0 } else { &mut e.1 }) += n;
            }
            m
        }, |x, n| *x = (x.0 + n.0, x.1 + n.1))
    }
    /// distinct visitors per agent whose first hit of the day is in slots [a, b)
    pub fn agent_visitors(&self, a: i64, b: i64) -> BTreeMap<&str, i64> {
        self.sum(|p| {
            let mut m = BTreeMap::new();
            let days = (a.div_euclid(SLOTS_PER_DAY), 0, 0)..(b.max(a).div_euclid(SLOTS_PER_DAY) + 1, 0, 0);
            p.seen.range(days).filter(|x| (a..b).contains(x.1)).for_each(|((_, ag, _), _)| *m.entry(*ag).or_default() += 1);
            m
        }, |x, n| *x += n)
    }
    /// (path or event name, hits, agents) in slots [a, b)
    pub fn agent_keys(&self, a: i64, b: i64, k: u8, agent: Option<&str>, path: Option<&str>) -> Vec<(&str, i64, usize)> {
        let mut m: BTreeMap<&str, (i64, HashSet<&str>)> = BTreeMap::new();
        for p in &self.parts {
            let (ag, only) = (agent.map(|x| p.names.m.get(x)), path.map(|x| p.names.m.get(x)));
            let mut one: BTreeMap<u32, (i64, HashSet<u32>)> = BTreeMap::new();
            for ((_, g, kk, key), n) in p.hits.range((a, 0, 0, 0)..(b.max(a), 0, 0, 0)) {
                if *kk == k && ag.is_none_or(|x| x == Some(g)) && only.is_none_or(|x| x == Some(key)) {
                    let e = one.entry(*key).or_default();
                    e.0 += n;
                    e.1.insert(*g);
                }
            }
            for (key, (n, g)) in one {
                let e = m.entry(&p.names.v[key as usize]).or_default();
                e.0 += n;
                e.1.extend(g.iter().map(|g| &p.names.v[*g as usize][..]));
            }
        }
        m.into_iter().map(|(k, (n, g))| (k, n, g.len())).collect()
    }
}

/// the last title of every stored path, and how often one changed
#[derive(Default)]
pub struct Titles {
    pub ver: i64,
    m: HashMap<String, String>,
}
impl Titles {
    pub fn read(j: &J) -> Titles {
        Titles { ver: j.i("ver"), m: j.list("titles").iter().filter_map(|x| Some((x.arr()?.first()?.str()?.into(), x.arr()?.get(1)?.str()?.into()))).collect() }
    }
}
/// the stored titles with the newer ones of the tail over them
#[derive(Default)]
pub struct Titled {
    base: Arc<Titles>,
    over: HashMap<String, String>,
    pub ver: i64,
}
impl Titled {
    pub fn new(base: Arc<Titles>, tail: &[Arc<Rec>]) -> Titled {
        let mut t = Titled { ver: base.ver, base, over: HashMap::new() };
        for r in tail.iter().filter(|r| r.kind == kind::TITLE) {
            let Ok(j) = J::parse(&r.data) else { continue };
            if let [J::Str(p), J::Str(x)] = j.arr().unwrap_or(&[]) {
                if t.get(p) != Some(x) {
                    t.over.insert(p.clone(), x.clone());
                    t.ver += 1;
                }
            }
        }
        t
    }
    pub fn get(&self, path: &str) -> Option<&String> {
        self.over.get(path).or_else(|| self.base.m.get(path))
    }
    /// the new table, if the tail changes it
    pub fn text(&self) -> Option<String> {
        if self.over.is_empty() {
            return None;
        }
        let mut m: BTreeMap<&String, &String> = self.base.m.iter().collect();
        m.extend(&self.over);
        Some(obj! {"ver": self.ver, "titles": m.into_iter().map(|(p, t)| J::Arr(vec![p.into(), t.into()])).collect::<Vec<_>>()}.to_string())
    }
}
