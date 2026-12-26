//! One site's data over the storage interface (store.rs).
//!
//!   the log                         what came in since the manifest: events, titles, counters of bots and AI agents
//!   the manifest                    which objects count and up to which log record they reach; replaced as a whole
//!   seg/<day>-<nonce>-<hash>        segments made by hbcore
//!   tab/<month>-<nonce>-<hash>      small JSON tables, one per month and kind: the days' segment lists; the counters
//!   tab/titles-<nonce>-<hash>       page titles
//!   notes.json, salt/<day>          documents: chart notes; the day's visitor-id salt, deleted two days later
//!
//! A step puts new objects, then commits a manifest that names them. If somebody else committed first, the step is
//! dropped with its objects and done again from the new state. Objects no longer named stay in the manifest's trash
//! for a while, for reads that began before. The nonce makes every name new, so a deletion never hits another writer.
use crate::core::{self, op, Res, E};
use crate::engine::{plan_day, Action};
use crate::env::Env;
use crate::js::{self, hex, sha256, J};
use crate::notes::Notes;
use crate::side::{self, Counts, Side, Titled, Titles, SLOT_US};
use crate::store::{Io, NewRec, Op, Rec, Reply, Rule, Snapshot, Ver};
use crate::time::{iso_day, month_of, DAY_US};
use crate::{obj, traffic};
use hbcore::ingest::{self, Built, Facts};
use hbcore::{day::C_USER_IDS, event, seg};
use std::cell::OnceCell;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::Arc;

/// bot and agent counters older than this are dropped, a month at a time
const KEEP_DAYS: i64 = 400;
/// a day's salt is kept this many days after it
const SALT_DAYS: i64 = 2;
/// the log is turned into segments after this many records, or this long after the first one
const PART_EVENTS: usize = 2000;
const PART_AGE_US: i64 = 15 * 60_000_000;
/// the most events of one new segment, and the most log records of one step
const MAX_PART: usize = 8000;
const MAX_FOLD: usize = 40_000;
/// about how many bytes one batch reads
pub const BATCH: usize = 8 << 20;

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
    /// the visitors' ids are gone
    fn forgot(&self) -> bool {
        let p = seg::LOGICAL[C_USER_IDS] as usize;
        !self.rollup_only && self.offs.get(p + 1).is_some_and(|e| seg::is_forgotten(e - self.offs[p]))
    }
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

#[derive(Clone, Default, Debug)]
pub struct Manifest {
    /// the last log record the tables below contain
    pub log_pos: i64,
    /// events ever folded into segments, and the time of the oldest
    pub events: i64,
    first_us: Option<i64>,
    next_seq: i64,
    /// month -> table
    days: BTreeMap<String, String>,
    side: BTreeMap<String, String>,
    titles: Option<String>,
    /// read from the first format, whose finished days have all their visitors' ids
    old: bool,
    /// days that may need a merge or a seal, or still have their visitors' ids
    work: BTreeSet<i64>,
    /// replaced objects (paths under the site) and when
    trash: Vec<(String, i64)>,
}
impl Manifest {
    /// "humble-manifest 2 <sha-256 of the rest>\n" + JSON
    fn text(&self) -> Vec<u8> {
        let map = |m: &BTreeMap<String, String>| J::Obj(m.iter().map(|(k, v)| (k.clone(), J::from(v))).collect());
        let j = obj! {"log_pos": self.log_pos, "events": self.events, "first_us": self.first_us, "next_seq": self.next_seq, "days": map(&self.days), "side": map(&self.side), "titles": self.titles.clone(),
            "work": self.work.iter().copied().collect::<Vec<i64>>(), "trash": self.trash.iter().map(|(k, t)| J::Arr(vec![k.into(), (*t).into()])).collect::<Vec<_>>()}.to_string();
        format!("humble-manifest 2 {}\n{j}\n", hex(&sha256(format!("{j}\n").as_bytes()))).into_bytes()
    }
    pub fn read(b: &[u8]) -> Result<Manifest, String> {
        let s = std::str::from_utf8(b).map_err(|_| "not text")?;
        let (head, rest) = s.split_once('\n').ok_or("cut short")?;
        let h: Vec<&str> = head.split(' ').collect();
        if h.len() != 3 || h[0] != "humble-manifest" {
            return Err("not a manifest".into());
        }
        if h[1] != "1" && h[1] != "2" {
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
        Ok(Manifest {
            old: h[1] == "1", log_pos: j.i("log_pos"), events: j.i("events"), first_us: j.has("first_us").and_then(J::num).map(|n| n as i64), next_seq: j.i("next_seq"), days: map("days"), side: map("side"),
            titles: j.get("titles").and_then(J::str).map(String::from), work: j.list("work").iter().filter_map(|d| Some(d.num()? as i64)).collect(),
            trash: j.list("trash").iter().filter_map(|x| Some((x.arr()?.first()?.str()?.to_string(), x.arr()?.get(1)?.num()? as i64))).collect(),
        })
    }
    fn tabs(&self) -> impl Iterator<Item = &String> {
        self.days.values().chain(self.side.values()).chain(&self.titles)
    }
    /// the objects a copy of the site needs (paths under it); `read` fetches a table
    pub fn objects(&self, read: &dyn Fn(&str) -> Result<Vec<u8>, String>) -> Result<Vec<String>, String> {
        let mut out: Vec<String> = self.tabs().map(|n| format!("tab/{n}")).collect();
        for n in self.days.values() {
            let p = format!("tab/{n}");
            if let Table::Days(d) = Table::read(&checked(&p, read(&p)?)?)? {
                out.extend(d.iter().flat_map(|r| &r.segs).map(|g| format!("seg/{}", g.k)));
            }
        }
        Ok(out)
    }
}

enum Table {
    Days(Vec<DayRow>),
    Counts(Arc<Counts>),
    Titles(Arc<Titles>),
}
impl Table {
    fn read(b: &[u8]) -> Result<Table, String> {
        let j = J::parse(b)?;
        Ok(if j.get("days").is_some() {
            Table::Days(j.list("days").iter().map(|d| DayRow { day: d.i("day"), segs: d.list("segs").iter().map(|g| Seg::of(g, g.s("k").into(), g.i("seq"), g.b("rollup_only"))).collect() }).collect())
        } else if j.get("titles").is_some() {
            Table::Titles(Arc::new(Titles::read(&j)))
        } else {
            Table::Counts(Arc::new(Counts::read(&j)))
        })
    }
}
/// an object against the hash in its name
fn checked(name: &str, b: Vec<u8>) -> Result<Vec<u8>, String> {
    if Some(&hex(&sha256(&b)[..16])[..]) != name.rsplit('-').next() {
        return Err(format!("{name}: damaged (the content does not match its name). Restore a backup."));
    }
    Ok(b)
}

/// an event of the log's tail
pub struct Ev {
    pub id: i64,
    pub day: i64,
    ts: i64,
    rec: Arc<Rec>,
}
impl Ev {
    pub fn data(&self) -> &[u8] {
        &self.rec.data
    }
}
fn events(recs: &[Arc<Rec>]) -> Vec<Ev> {
    recs.iter().filter(|r| r.kind == kind::EVENT).filter_map(|r| {
        let ts = hbcore::event::decode(&r.data).ok()?.ts;
        Some(Ev { id: r.id, day: ts.div_euclid(DAY_US), ts, rec: r.clone() })
    }).collect()
}

/// one consistent view of a site
pub struct View {
    ver: Option<Ver>,
    pub man: Arc<Manifest>,
    pub notes: Arc<Notes>,
    recs: Vec<Arc<Rec>>,
    since: i64,
    evs: OnceCell<Vec<Ev>>,
}
impl View {
    pub fn tail(&self) -> &[Ev] {
        self.evs.get_or_init(|| events(&self.recs))
    }
    /// was an event ever stored
    pub fn has_data(&self) -> bool {
        self.man.events > 0 || !self.tail().is_empty()
    }
    /// the time of the oldest stored event
    pub fn oldest(&self) -> Option<i64> {
        self.man.first_us.into_iter().chain(self.tail().iter().map(|e| e.ts)).min()
    }
}
/// the tables of a view that a question needs
#[derive(Default)]
pub struct Data {
    pub rows: Vec<DayRow>,
    pub side: Side,
    pub titles: Titled,
}
/// which tables: UTC days and slots of counters, both [from, to), and the titles
#[derive(Default, Clone)]
pub struct Want {
    pub days: Option<(i64, i64)>,
    pub slots: Option<(i64, i64)>,
    pub titles: bool,
}

/// a site and the way to its data, for the time of one call
pub struct Site<'a> {
    pub host: String,
    pub env: &'a Env<'a>,
    pub io: &'a Io,
}

/// what one step changes
#[derive(Default)]
struct Change {
    /// new objects: path under the site, bytes
    put: Vec<(String, Vec<u8>)>,
    rows: Vec<DayRow>,
    /// days with nothing left to do
    done: Vec<i64>,
    fold: Option<Fold>,
}
struct Fold {
    pos: i64,
    events: i64,
    first_us: Option<i64>,
    next_seq: i64,
    side: Vec<(String, String)>,
    /// months of counters that are too old
    old: Vec<String>,
    titles: Option<String>,
}

fn wrong(what: &str) -> E {
    E::Internal(format!("the storage gave another kind of answer to {what}"))
}

impl Site<'_> {
    pub fn key(&self, path: &str) -> String {
        format!("sites/{}/{path}", self.host)
    }
    fn cached(&self, path: &str) -> String {
        format!("{}|{path}", self.host)
    }

    // ------------------------------------------------------------------------------------------ reading

    fn snapshot(&self) -> Op {
        Op::Snapshot { site: self.host.clone() }
    }
    fn view_of(&self, s: Snapshot, notes: Arc<Notes>) -> Res<View> {
        let (ver, man) = match s.manifest {
            None => (None, Arc::new(Manifest::default())),
            Some((v, b)) => {
                let k = self.cached(&format!("man/{v}"));
                let m = match self.env.cache.get::<Manifest>(&k) {
                    Some(m) => m,
                    None => {
                        let m = Arc::new(Manifest::read(&b).map_err(|e| E::Internal(format!("{}: {e}. Restore a backup.", self.key("manifest"))))?);
                        self.env.cache.put(k, m.clone(), b.len() * 2);
                        m
                    }
                };
                (Some(v), m)
            }
        };
        Ok(View { ver, man, notes, recs: s.tail, since: s.since, evs: OnceCell::new() })
    }
    /// The first manifests had no `first_us` and no `work`: both follow from the tables. The next commit writes them.
    /// After format 1 every day is looked at once more, so that the finished ones forget their visitors' ids.
    async fn complete(&self, mut v: View) -> Res<View> {
        if v.man.events > 0 && (v.man.first_us.is_none() || v.man.old) {
            let t = self.tables(v.man.days.values()).await?;
            let rows = || t.values().filter_map(|t| if let Table::Days(d) = &**t { Some(d) } else { None }).flatten();
            let mut m = (*v.man).clone();
            m.first_us = rows().flat_map(|r| &r.segs).map(|g| g.tmin).min();
            m.work = rows().map(|r| r.day).collect();
            m.old = false;
            v.man = Arc::new(m);
        }
        Ok(v)
    }
    /// the data without the notes
    async fn plain_view(&self) -> Res<View> {
        match self.io.one(self.snapshot()).await? {
            Reply::Snapshot(s) => self.complete(self.view_of(s, Arc::default())?).await,
            _ => Err(wrong("Snapshot")),
        }
    }
    pub async fn view(&self) -> Res<View> {
        let mut r = self.io.batch(vec![self.snapshot(), Op::Doc { key: self.key(NOTES) }]).await.into_iter();
        match (r.next().ok_or(wrong("Snapshot"))??, r.next().ok_or(wrong("Doc"))??) {
            (Reply::Snapshot(s), Reply::Doc(d)) => self.complete(self.view_of(s, self.notes_of(d)?)?).await,
            _ => Err(wrong("Snapshot")),
        }
    }
    pub fn notes_of(&self, d: Option<(Ver, Arc<[u8]>)>) -> Res<Arc<Notes>> {
        let Some((v, b)) = d else { return Ok(Arc::default()) };
        let k = self.cached(&format!("notes/{v}"));
        if let Some(n) = self.env.cache.get(&k) {
            return Ok(n);
        }
        let n = Arc::new(Notes::read(&b).ok_or_else(|| E::Internal(format!("{}: not a notes file this program can read. Restore a backup, or move the file away.", self.key(NOTES))))?);
        self.env.cache.put(k, n.clone(), b.len() * 2);
        Ok(n)
    }

    /// tables by name, those not in the cache in one batch
    async fn tables(&self, names: impl Iterator<Item = &String>) -> Res<HashMap<String, Arc<Table>>> {
        let (mut out, mut miss) = (HashMap::new(), Vec::new());
        for n in names {
            match self.env.cache.get::<Table>(&self.cached(n)) {
                Some(t) => drop(out.insert(n.clone(), t)),
                None if miss.contains(n) => {}
                None => miss.push(n.clone()),
            }
        }
        let keys: Vec<String> = miss.iter().map(|n| self.key(&format!("tab/{n}"))).collect();
        for (n, b) in miss.into_iter().zip(self.whole(&keys).await?) {
            let size = b.len() * 2;
            let t = Arc::new(Table::read(&b).map_err(E::Internal)?);
            self.env.cache.put(self.cached(&n), t.clone(), size);
            out.insert(n, t);
        }
        Ok(out)
    }
    /// whole objects, checked against their names
    async fn whole(&self, keys: &[String]) -> Res<Vec<Vec<u8>>> {
        let r = self.io.batch(keys.iter().map(|k| Op::Read { key: k.clone(), ranges: vec![] }).collect()).await;
        keys.iter().zip(r).map(|(k, r)| match r.map_err(|e| E::Internal(format!("{k}: {e}. Restore a backup.")))? {
            Reply::Bytes(mut b) if b.len() == 1 => checked(k, b.remove(0)).map_err(E::Internal),
            _ => Err(wrong("Read")),
        }).collect()
    }
    /// whole segments, a group of them at a time
    pub async fn segments(&self, segs: &[&Seg]) -> Res<Vec<Vec<u8>>> {
        self.whole(&segs.iter().map(|g| self.key(&format!("seg/{}", g.k))).collect::<Vec<_>>()).await
    }

    /// The tables a question needs, in one batch. What is asked for again comes from the cache.
    pub async fn data(&self, v: &View, w: Want) -> Res<Data> {
        let m = &v.man;
        let in_days = |x: &&String| w.days.is_some_and(|(a, b)| a < b && (month_of(a)..=month_of(b - 1)).contains(*x));
        let days: Vec<&String> = m.days.iter().filter(|x| in_days(&x.0)).map(|x| x.1).collect();
        let slots: Vec<&String> = m.side.iter().filter(|x| w.slots.is_some_and(|(a, b)| a < b && (month_of(a.div_euclid(side::SLOTS_PER_DAY))..=month_of((b - 1).div_euclid(side::SLOTS_PER_DAY))).contains(x.0))).map(|x| x.1).collect();
        let titles = m.titles.iter().filter(|_| w.titles);
        let t = self.tables(days.iter().copied().chain(slots.iter().copied()).chain(titles)).await?;
        let mut out = Data::default();
        if let Some((a, b)) = w.days {
            for n in days {
                if let Table::Days(d) = &*t[n] {
                    out.rows.extend(d.iter().filter(|r| (a..b).contains(&r.day)).cloned());
                }
            }
        }
        if w.slots.is_some() {
            out.side = Side::new(slots.iter().filter_map(|n| if let Table::Counts(c) = &*t[*n] { Some(c.clone()) } else { None }).collect(), &v.recs);
        }
        if w.titles {
            out.titles = Titled::new(titles_of(&t, m), &v.recs);
        }
        Ok(out)
    }

    // ------------------------------------------------------------------------------------------ writing

    /// true: safe in the log
    pub async fn append(&self, recs: Vec<NewRec>, durable: bool) -> bool {
        match self.io.one(Op::Append { site: self.host.clone(), recs, durable }).await {
            Ok(_) => true,
            Err(e) => {
                (self.env.log)(&format!("{}: not stored: {e}", self.host));
                false
            }
        }
    }
    /// the salt of a UTC day, made and stored on first use
    pub async fn salt(&self, day: i64) -> Res<String> {
        let key = self.key(&format!("salt/{}", iso_day(day)));
        for _ in 0..5 {
            let Reply::Doc(d) = self.io.one(Op::Doc { key: key.clone() }).await? else { return Err(wrong("Doc")) };
            let old = d.as_ref().and_then(|d| std::str::from_utf8(&d.1).ok()).filter(|s| s.len() == 32 && s.bytes().all(|c| c.is_ascii_hexdigit()));
            if let Some(s) = old {
                return Ok(s.into());
            }
            let s = hex(&self.env.random()[..16]);
            if let Reply::Swapped(true) = self.io.one(Op::Swap { key: key.clone(), expect: d.map(|d| d.0), data: s.clone().into_bytes() }).await? {
                return Ok(s);
            }
            // another instance made it at the same moment: take that one
        }
        Err(E::Internal("the day's salt keeps changing".into()))
    }
    /// deletes the salts of days long over; the host calls it a few times a day
    pub async fn drop_salts(&self, now: i64) -> Res<()> {
        let dir = self.key("salt/");
        let Reply::List(l) = self.io.one(Op::List { prefix: dir.clone() }).await? else { return Err(wrong("List")) };
        let cut = iso_day(now.div_euclid(DAY_US) - SALT_DAYS);
        let keys: Vec<String> = l.into_iter().map(|e| e.key).filter(|k| k[dir.len()..] < cut[..]).collect();
        if !keys.is_empty() {
            self.io.one(Op::Delete { keys, secret: true }).await?;
        }
        Ok(())
    }

    /// Can no view get one of the day's visitor ids any more? They come from its salt, so not the clock decides, but
    /// whether the salt is there. A view that still comes for that day makes a new one, and counts as a new visitor.
    async fn salt_gone(&self, day: i64, now: i64) -> Res<bool> {
        Ok(now.div_euclid(DAY_US) - SALT_DAYS > day && matches!(self.io.one(Op::Doc { key: self.key(&format!("salt/{}", iso_day(day))) }).await?, Reply::Doc(None)))
    }

    /// The log records of one view or custom event, which `core::ingest` built from `facts` with any salt: only the
    /// visitor's id depends on the salt, so it is all that is worked out again here.
    pub async fn event(&self, facts: &Facts<'_>, built: Built, rec: &[u8]) -> Res<Vec<NewRec>> {
        let salt = self.salt(built.day).await?;
        let mut e = event::decode(rec).map_err(|e| E::Internal(e.name().into()))?;
        e.user = ingest::visitor_id(&ingest::parse_salt(salt.as_bytes()).ok_or_else(|| E::Internal("a bad salt".into()))?, facts.ip, facts.ua, e.site);
        let mut data = Vec::with_capacity(rec.len());
        event::encode(&mut data, &e);
        let mut v = vec![NewRec { kind: kind::EVENT, data, rule: Rule::Keep }];
        v.extend(built.title.map(|(path, t)| title(&String::from_utf8_lossy(&path), &String::from_utf8_lossy(&t))));
        Ok(v)
    }
    /// the log records of one hit of an AI agent; it never becomes an event
    pub async fn agent(&self, facts: &Facts<'_>, body: &J, agent: &str) -> Res<Vec<NewRec>> {
        let event = body.get("n").and_then(J::str).filter(|n| !n.is_empty() && *n != "pageview");
        // hbcore reports the stored path only with a title
        let given = body.get("t").and_then(J::str).filter(|t| !js::trim(t).is_empty());
        let day = facts.ts.div_euclid(DAY_US);
        let salt = self.salt(day).await?;
        let with_title = event.is_none().then(|| body.clone().with("t", given.unwrap_or("-")).to_string());
        let hit = Facts { ua: traffic::PARSE_UA.as_bytes(), body: with_title.as_ref().map_or(facts.body, |b| b.as_bytes()), sites: facts.sites.clone(), keep: facts.keep.clone(), ..*facts };
        let b = core::ingest(&hit)?.0;
        let text = |b: &[u8]| String::from_utf8_lossy(b).into_owned();
        let (path, clean) = b.title.map_or_else(Default::default, |(p, t)| (text(&p), text(&t)));
        let slot = facts.ts.div_euclid(SLOT_US);
        let key = event.map_or(&path[..], |e| crate::js::cut16(e, 200)).to_string();
        // the visitor: the idea of hbcore's visitor id, cut to 64 bits
        let h = hex(&sha256(&[format!("{salt}|").as_bytes(), &b.site, b"\0", facts.ip, b"\0", facts.ua].concat())[..8]);
        let mut v = vec![
            NewRec { kind: kind::AGENT, data: row(vec![slot.into(), agent.into(), (event.is_some() as i64).into(), key.into(), 1.into()]), rule: Rule::Count },
            NewRec { kind: kind::AGENT_VISITOR, data: row(vec![slot.into(), day.into(), agent.into(), (&h).into()]), rule: Rule::Last(format!("v/{day}/{agent}/{h}")) },
        ];
        v.extend(given.filter(|_| event.is_none()).map(|_| title(&path, &clean)));
        Ok(v)
    }

    // ------------------------------------------------------------------------------------------ compaction

    /// One step if something is due: (what, events). "conflict": another writer was faster, try again.
    pub async fn tick(&self, now: i64, force: bool) -> Res<Option<(&'static str, i64)>> {
        let v = self.plain_view().await?;
        if !v.recs.is_empty() && (force || v.recs.len() >= PART_EVENTS || now - v.since >= PART_AGE_US) {
            return self.fold(&v).await.map(Some);
        }
        let mut done = Vec::new();
        if !v.man.work.is_empty() {
            let months: BTreeSet<String> = v.man.work.iter().map(|d| month_of(*d)).collect();
            let t = self.tables(months.iter().filter_map(|m| v.man.days.get(m))).await?;
            for day in &v.man.work {
                let row = v.man.days.get(&month_of(*day)).and_then(|n| if let Table::Days(d) = &*t[n] { d.iter().find(|r| r.day == *day) } else { None });
                let closed = now >= (day + 1) * DAY_US + 60_000_000 && !v.tail().iter().any(|e| e.day == *day);
                if let Some((r, a)) = row.and_then(|r| plan_day(r, closed, self.env.tuning.segment).map(|a| (r, a))) {
                    return self.act(&v, r, a, done).await.map(Some);
                }
                if closed {
                    match row.and_then(|r| r.segs.iter().find(|g| !g.rollup_only && !g.forgot()).map(|g| (r, g))) {
                        None => done.push(*day),
                        Some((r, g)) if self.salt_gone(*day, now).await? => {
                            return self.act(&v, r, Action { kind: "forget", inputs: vec![g.clone()], ranges: vec![] }, done).await.map(Some);
                        }
                        Some(_) => {} // later
                    }
                }
            }
        }
        if !done.is_empty() || v.man.trash.iter().any(|t| self.expired(t.1)) {
            self.commit(&v, Change { done, ..Change::default() }).await?;
        }
        Ok(None)
    }
    fn expired(&self, since: i64) -> bool {
        self.env.now - since >= self.env.tuning.grace
    }
    /// a name nobody used before
    fn name(&self, dir: &str, pre: &str, b: &[u8]) -> String {
        format!("{dir}/{pre}-{}-{}", hex(&self.env.random()[..4]), hex(&sha256(b)[..16]))
    }
    /// takes over hbcore's new segments
    fn take(&self, c: &mut Change, day: i64, js: &[J], bufs: Vec<Vec<u8>>, seq: i64, rollup_only: bool) -> Vec<Seg> {
        js.iter().zip(bufs).map(|(j, b)| {
            let p = self.name("seg", &iso_day(day), &b);
            let g = Seg::of(j, p[4..].into(), seq, rollup_only);
            c.put.push((p, b));
            g
        }).collect()
    }

    /// The oldest part of the log becomes one or more small segments per day; the counters and titles become tables.
    async fn fold(&self, v: &View) -> Res<(&'static str, i64)> {
        let recs = &v.recs[..v.recs.len().min(MAX_FOLD)];
        let evs = events(recs);
        let lost = recs.iter().filter(|r| r.kind == kind::EVENT).count() - evs.len();
        if lost > 0 {
            (self.env.log)(&format!("{}: {lost} records of the log are not events this program can read; left out", self.host));
        }
        let mut by: BTreeMap<i64, Vec<&Ev>> = BTreeMap::new();
        evs.iter().for_each(|e| by.entry(e.day).or_default().push(e));
        let day_months: BTreeSet<String> = by.keys().map(|d| month_of(*d)).collect();
        let counted: Vec<(String, &Arc<Rec>)> = recs.iter().filter_map(|r| Some((side::month_of_rec(r)?, r))).collect();
        let side_months: BTreeSet<&String> = counted.iter().map(|x| &x.0).collect();
        let m = &v.man;
        let has_titles = recs.iter().any(|r| r.kind == kind::TITLE);
        let t = self.tables(day_months.iter().filter_map(|x| m.days.get(x)).chain(side_months.iter().filter_map(|x| m.side.get(*x))).chain(m.titles.iter().filter(|_| has_titles))).await?;

        let mut c = Change::default();
        let mut next_seq = m.next_seq;
        for (day, evs) in by {
            let old = m.days.get(&month_of(day)).and_then(|n| if let Table::Days(d) = &*t[n] { d.iter().find(|r| r.day == day) } else { None });
            let mut row = old.cloned().unwrap_or(DayRow { day, segs: vec![] });
            for part in evs.chunks(MAX_PART) {
                let framed = core::frame(part.iter().map(|e| e.data()));
                let (j, bufs) = core::call(op::PART, &obj! {"site": &self.host, "day": day, "codec": 1}, &[&framed])?;
                row.segs.append(&mut self.take(&mut c, day, &[j], bufs, next_seq, false));
                next_seq += 1;
            }
            c.rows.push(row);
        }
        let (mut sides, mut newest) = (Vec::new(), None);
        for month in side_months {
            let mut n = m.side.get(month).and_then(|n| if let Table::Counts(c) = &*t[n] { Some((**c).clone()) } else { None }).unwrap_or_default();
            counted.iter().filter(|x| x.0 == *month).for_each(|(_, r)| n.apply(r.kind, &r.data));
            newest = newest.max(n.newest());
            sides.push((month.clone(), n.text()));
        }
        let old = newest.map_or(vec![], |n| m.side.keys().filter(|x| side::month_end(x) <= n - KEEP_DAYS * side::SLOTS_PER_DAY).cloned().collect());
        c.fold = Some(Fold {
            pos: recs[recs.len() - 1].id, events: evs.len() as i64, first_us: evs.iter().map(|e| e.ts).min(), next_seq, side: sides, old,
            titles: has_titles.then(|| Titled::new(titles_of(&t, m), recs).text()).flatten(),
        });
        Ok(if self.commit(v, c).await? { ("l0", evs.len() as i64) } else { ("conflict", 0) })
    }

    /// One merge, split, seal, day rollup or forgetting of ids.
    async fn act(&self, v: &View, row: &DayRow, a: Action, done: Vec<i64>) -> Res<(&'static str, i64)> {
        let day = row.day;
        let mut bufs = self.segments(&a.inputs.iter().collect::<Vec<_>>()).await?;
        if a.kind == "rollup" {
            // only each shard's meta and rollup chunks; they lead the object
            bufs = a.inputs.iter().zip(&bufs).flat_map(|(g, b)| (0..crate::serve::rollup_prefix()).map(|p| b[g.offs[p] as usize..g.offs[p + 1] as usize].to_vec())).collect();
        }
        let refs: Vec<&[u8]> = bufs.iter().map(|b| &b[..]).collect();
        let level = a.inputs.iter().map(|g| g.level).max().unwrap_or(0) + (a.kind != "split") as i64;
        let req = obj! {"site": &self.host, "day": day, "codec": 1};
        let (j, out) = if a.kind == "rollup" {
            core::call(op::DAY_ROLLUP, &req, &refs)?
        } else if a.kind == "forget" {
            core::call(op::FORGET, &req, &refs)?
        } else {
            let ranges = J::Arr(a.ranges.iter().map(|(lo, hi)| J::from(vec![*lo, *hi])).collect());
            core::call(op::MERGE, &req.with("level", level).with("seal", a.kind == "seal").with("ranges", ranges), &refs)?
        };
        let seq = a.inputs.iter().map(|g| g.seq).min().unwrap_or(0);
        let mut c = Change { done, ..Change::default() };
        let new = self.take(&mut c, day, j.list("segs"), out, seq, a.kind == "rollup");
        let (before, after): (i64, i64) = (a.inputs.iter().map(|g| g.n).sum(), new.iter().map(|g| g.n).sum());
        if before != after {
            return Err(E::Internal(format!("{} of day {day} lost events: {before} in, {after} out; nothing was changed", a.kind)));
        }
        let gone = |g: &Seg| if a.kind == "rollup" { g.rollup_only } else { a.inputs.iter().any(|x| x.k == g.k) };
        let mut segs: Vec<Seg> = row.segs.iter().filter(|g| !gone(g)).cloned().collect();
        segs.extend(new);
        segs.sort_by_key(|g| (g.seq, g.lo));
        c.rows.push(DayRow { day, segs });
        Ok(if self.commit(v, c).await? { (a.kind, before) } else { ("conflict", 0) })
    }

    /// New objects, then the manifest that names them. false: another writer was faster, nothing was changed.
    async fn commit(&self, v: &View, mut c: Change) -> Res<bool> {
        let mut man = (*v.man).clone();
        let mut old: Vec<String> = Vec::new();
        let new: BTreeMap<i64, DayRow> = std::mem::take(&mut c.rows).into_iter().map(|r| (r.day, r)).collect();
        for m in new.keys().map(|d| month_of(*d)).collect::<BTreeSet<_>>() {
            let was = man.days.get(&m).cloned();
            let mut all: BTreeMap<i64, DayRow> = BTreeMap::new();
            if let Some(n) = &was {
                if let Table::Days(d) = &*self.tables([n].into_iter()).await?[n] {
                    all.extend(d.iter().map(|r| (r.day, r.clone())));
                }
            }
            for (d, r) in new.iter().filter(|x| month_of(*x.0) == m) {
                if let Some(o) = all.insert(*d, r.clone()) {
                    old.extend(o.segs.iter().filter(|g| !r.segs.iter().any(|x| x.k == g.k)).map(|g| format!("seg/{}", g.k)));
                }
            }
            let text = obj! {"days": all.values().map(|r| obj! {"day": r.day, "segs": r.segs.iter().map(Seg::json).collect::<Vec<_>>()}).collect::<Vec<_>>()}.to_string();
            let n = self.table(&mut c.put, &m, text);
            old.extend(man.days.insert(m, n).map(|n| format!("tab/{n}")));
        }
        man.work.retain(|d| !c.done.contains(d));
        man.work.extend(new.keys());
        if let Some(f) = c.fold {
            (man.log_pos, man.next_seq) = (f.pos, f.next_seq);
            man.events += f.events;
            man.first_us = man.first_us.into_iter().chain(f.first_us).min();
            for (m, text) in f.side {
                let n = self.table(&mut c.put, &m, text);
                old.extend(man.side.insert(m, n).map(|n| format!("tab/{n}")));
            }
            old.extend(f.old.iter().filter_map(|m| man.side.remove(m)).map(|n| format!("tab/{n}")));
            if let Some(t) = f.titles {
                let n = self.table(&mut c.put, "titles", t);
                old.extend(man.titles.replace(n).map(|n| format!("tab/{n}")));
            }
        }
        let (gone, stay): (Vec<_>, Vec<_>) = std::mem::take(&mut man.trash).into_iter().partition(|t| self.expired(t.1));
        man.trash = stay.into_iter().chain(old.into_iter().map(|k| (k, self.env.now))).collect();

        let mine: Vec<String> = c.put.iter().map(|x| self.key(&x.0)).collect();
        let r = self.io.batch(c.put.into_iter().map(|(k, data)| Op::Put { key: self.key(&k), data }).collect()).await;
        if let Some(Err(e)) = r.into_iter().find(Result::is_err) {
            // no manifest names them: a full disk must not fill up with leftovers
            let _ = self.io.one(Op::Delete { keys: mine, secret: false }).await;
            return Err(E::Internal(e));
        }
        // an error leaves open whether the new manifest counts, so its objects stay; gc removes them if not
        match self.io.one(Op::Commit { site: self.host.clone(), expect: v.ver.clone(), log_pos: man.log_pos, manifest: man.text() }).await? {
            Reply::Swapped(true) => {
                if !gone.is_empty() {
                    let _ = self.io.one(Op::Delete { keys: gone.iter().map(|t| self.key(&t.0)).collect(), secret: false }).await;
                }
                Ok(true)
            }
            _ => {
                if !mine.is_empty() {
                    let _ = self.io.one(Op::Delete { keys: mine, secret: false }).await;
                }
                Ok(false)
            }
        }
    }
    /// a new table: its name; the parsed form is kept for the next question
    fn table(&self, put: &mut Vec<(String, Vec<u8>)>, pre: &str, text: String) -> String {
        let p = self.name("tab", pre, text.as_bytes());
        let n = p[4..].to_string();
        if let Ok(t) = Table::read(text.as_bytes()) {
            self.env.cache.put(self.cached(&n), Arc::new(t), text.len() * 2);
        }
        put.push((p, text.into_bytes()));
        n
    }

    /// Deletes objects that no manifest names, left by steps that were cut off. `min_age` (µs) must be longer than a
    /// step can take, unless the host knows that no step runs.
    pub async fn gc(&self, min_age: i64) -> Res<usize> {
        let mut found = Vec::new();
        for r in self.io.batch(["seg/", "tab/"].map(|d| Op::List { prefix: self.key(d) }).into()).await {
            let Reply::List(l) = r? else { return Err(wrong("List")) };
            found.extend(l.into_iter().filter(|e| e.age >= min_age).map(|e| e.key));
        }
        if found.is_empty() {
            return Ok(0);
        }
        let v = self.plain_view().await?;
        let t = self.tables(v.man.days.values()).await?;
        let mut live: BTreeSet<String> = v.man.tabs().map(|n| self.key(&format!("tab/{n}"))).chain(v.man.trash.iter().map(|x| self.key(&x.0))).collect();
        for d in t.values() {
            if let Table::Days(d) = &**d {
                live.extend(d.iter().flat_map(|r| &r.segs).map(|g| self.key(&format!("seg/{}", g.k))));
            }
        }
        found.retain(|k| !live.contains(k));
        let n = found.len();
        if n > 0 {
            self.io.one(Op::Delete { keys: found, secret: false }).await?;
        }
        Ok(n)
    }

    /// Is everything there that the manifest names, whole? For a host that starts on existing data. A new site gets an
    /// empty manifest, so that a lost one is noticed later.
    pub async fn check(&self) -> Res<()> {
        let mut have = HashMap::new();
        for r in self.io.batch(["seg/", "tab/"].map(|d| Op::List { prefix: self.key(d) }).into()).await {
            let Reply::List(l) = r? else { return Err(wrong("List")) };
            have.extend(l.into_iter().map(|e| (e.key, e.size)));
        }
        let v = self.view().await?;
        if v.ver.is_none() && !have.is_empty() {
            // the manifest was lost, and starting over would hide the data
            return Err(E::Internal(format!("{}: missing, but there is data beside it. Restore a backup.", self.key("manifest"))));
        }
        if v.ver.is_none() {
            self.io.one(Op::Commit { site: self.host.clone(), expect: None, manifest: v.man.text(), log_pos: 0 }).await?;
        }
        for t in self.tables(v.man.tabs()).await?.values() {
            let Table::Days(d) = &**t else { continue };
            for g in d.iter().flat_map(|r| &r.segs) {
                let k = self.key(&format!("seg/{}", g.k));
                match have.get(&k) {
                    None => return Err(E::Internal(format!("{k}: missing. Restore a backup."))),
                    Some(n) if *n != g.len => return Err(E::Internal(format!("{k}: {n} bytes instead of {}. Restore a backup.", g.len))),
                    _ => {}
                }
            }
        }
        Ok(())
    }
    /// tests: what is where
    pub async fn stats(&self) -> Res<J> {
        let v = self.view().await?;
        let d = self.data(&v, Want { days: Some((-ALL, ALL)), ..Want::default() }).await?;
        let segs = || d.rows.iter().flat_map(|r| &r.segs);
        Ok(obj! {"folded": v.man.events, "stored": segs().filter(|g| !g.rollup_only).map(|g| g.n).sum::<i64>(), "tail": v.tail().len(), "pending": v.recs.len(), "log_pos": v.man.log_pos,
            "segments": segs().count(), "sealed": segs().filter(|g| g.sealed).count(), "rollups": segs().filter(|g| g.rollup_only).count(), "forgot": segs().filter(|g| g.forgot()).count()})
    }
}
/// more days than any calendar here has
pub const ALL: i64 = 2_900_000;
pub const NOTES: &str = "notes.json";

fn titles_of(t: &HashMap<String, Arc<Table>>, m: &Manifest) -> Arc<Titles> {
    match m.titles.as_ref().and_then(|n| t.get(n)).map(|t| &**t) {
        Some(Table::Titles(x)) => x.clone(),
        _ => Arc::default(),
    }
}
fn row(v: Vec<J>) -> Vec<u8> {
    J::Arr(v).to_string().into_bytes()
}
fn title(path: &str, t: &str) -> NewRec {
    NewRec { kind: kind::TITLE, data: J::from(vec![path, t]).to_string().into_bytes(), rule: Rule::Last(format!("t/{path}")) }
}
/// a dropped bot
pub fn drop_rec(ts: i64, reason: &str) -> NewRec {
    NewRec { kind: kind::DROP, data: row(vec![ts.div_euclid(SLOT_US).into(), reason.into(), 1.into()]), rule: Rule::Count }
}
