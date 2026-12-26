//! The storage interface (src/store.rs) in the world it is hardest for: stateless functions over a remote database.
//! Requests and compaction steps of many instances run at once, one storage operation at a time in a random order; each
//! starts with an empty memory. Whatever the order, the answers must be those of one well-behaved process.
mod mem;
use hbapp::env::{Cache, Config, Env, Tuning, Words};
use hbapp::http::{Client, Req, Resp};
use hbapp::js::{sha256_hex, J};
use hbapp::site::{Manifest, Site};
use hbapp::store::{Job, Op, Replies, Step};
use hbapp::obj;
use mem::{Mem, Rng};

const T: i64 = 1_794_564_420_000_000; // 2026-11-13
const DAY: i64 = 86_400_000_000;
const UA: &str = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
const WORDS: Words = Words { token: "x", owner_key: "x", log: "x" };

/// what lives as long as the test process; every instance gets its own, so leaking them is the simple way
fn env(now: i64, seed: u64) -> &'static Env<'static> {
    let cfg = Box::leak(Box::new(Config { sites: vec!["a.test".into()], tz: "Europe/Berlin".into(), public: false, owner_sha256: sha256_hex(b"key"), url_params: vec![] }));
    let mut s = [7; 32];
    s[..8].copy_from_slice(&seed.to_le_bytes());
    let mut e = Env::new(now, s, cfg, Box::leak(Box::new(Cache::new(64 << 20))), &WORDS, &|_| {});
    (e.test, e.tuning) = (true, Tuning { grace: 5_000_000, segment: 40, ..Tuning::default() });
    Box::leak(Box::new(e))
}
fn req(method: &str, path: &str, body: String, ip: usize, time: i64) -> &'static Req {
    let (path, query) = path.split_once('?').unwrap_or((path, ""));
    let headers = [("authorization", "Bearer key"), ("user-agent", UA), ("host", "a.test"), ("x-test-time", &time.to_string())].map(|(k, v)| (k.to_string(), v.to_string())).into();
    Box::leak(Box::new(Req { method: method.into(), path: path.into(), query: query.into(), headers, body: body.into_bytes(), origin: "http://a.test".into(), client: Client { ip: format!("10.0.0.{ip}"), country: "DE".into(), ..Client::default() } }))
}
/// the n-th hit of the test's traffic: people, now and then an AI agent or a bot
fn hit(n: usize) -> &'static Req {
    let mut r = Rng(n as u64);
    let agent = if n % 11 == 0 { r#","w":1"# } else { "" };
    let ua = if n % 13 == 5 { "bot" } else { UA };
    let body = format!(r#"{{"d":"a.test","u":"https://a.test/{}","s":"desktop","t":"Title {}"{agent}}}"#, r.below(9), n / 50);
    let q = req("POST", "/_a/api/event", body, r.below(12), T - r.below(5) as i64 * DAY + n as i64 * 1_000_000);
    let mut q = q.clone();
    q.headers[1].1 = ua.into();
    Box::leak(Box::new(q))
}
fn overview() -> &'static Req {
    req("POST", "/_a/api/v1/overview", format!(r#"{{"site":"a.test","period":"custom","from":"2026-11-01","to":"2026-11-14","now":{}}}"#, T + DAY / 2), 0, 0)
}
fn json(r: &Resp) -> J {
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    J::parse(&r.body).unwrap()
}
fn views(j: &J) -> i64 {
    j.get("totals").map_or(0, |t| t.i("pageviews"))
}
/// the same answer from another store: versions apart
fn plain(j: J) -> String {
    j.with("etag", "").to_string()
}

enum Out {
    Http(Resp),
    Step,
}
/// a job with the operations it waits for, done one by one in any order
struct Running {
    job: Job<'static, Out>,
    todo: Vec<(usize, Op)>,
    done: Vec<Option<Result<hbapp::store::Reply, String>>>,
    batches: usize,
    id: usize,
}
impl Running {
    fn new(id: usize, job: Job<'static, Out>) -> Running {
        Running { job, todo: vec![], done: vec![], batches: 0, id }
    }
    /// one operation, or one step of the job
    fn go(&mut self, m: &Mem, r: &mut Rng) -> Option<Out> {
        if !self.todo.is_empty() {
            let (i, op) = self.todo.swap_remove(r.below(self.todo.len()));
            self.done[i] = Some(m.one(op));
            return None;
        }
        let replies: Replies = std::mem::take(&mut self.done).into_iter().map(|x| x.unwrap()).collect();
        match self.job.step(replies) {
            Step::Done(o) => Some(o),
            Step::Need(ops) => {
                self.batches += 1;
                self.done = ops.iter().map(|_| None).collect();
                self.todo = ops.into_iter().enumerate().collect();
                None
            }
        }
    }
}
fn http(e: &'static Env<'static>, q: &'static Req) -> Job<'static, Out> {
    let mut j = hbapp::api::handle(e, q);
    // a job in a job: the storage is asked by the outer one
    Job::new(|io| async move {
        let mut replies = vec![];
        loop {
            match j.step(replies) {
                Step::Done(r) => return Out::Http(r),
                Step::Need(ops) => replies = io.batch(ops).await,
            }
        }
    })
}
fn compact(e: &'static Env<'static>) -> Job<'static, Out> {
    Job::new(|io| async move {
        let s = Site { host: "a.test".into(), env: e, io: &io };
        let _ = s.tick(T + DAY / 2, true).await;
        Out::Step
    })
}
fn finish(m: &Mem, seed: u64) {
    for i in 0.. {
        let e = env(m.now.get(), seed + i);
        if Job::new(|io| async move { Site { host: "a.test".into(), env: e, io: &io }.tick(T + DAY / 2, true).await.unwrap() }).drive(m).is_none() {
            return;
        }
        assert!(i < 500, "the compaction does not end");
    }
}
fn ask(m: &Mem, seed: u64, q: &'static Req) -> Resp {
    hbapp::api::handle(env(m.now.get(), seed), q).drive(m)
}

const HITS: usize = 400;
/// jobs that are not hits have larger numbers
const OTHER: usize = 1_000_000;
/// one process, one request after the other
fn reference() -> String {
    let m = Mem::default();
    m.now.set(T);
    for n in 0..HITS {
        ask(&m, n as u64, hit(n));
    }
    plain(json(&ask(&m, 999, overview())))
}

/// Runs the traffic through many instances at once. Returns (events told "stored", told "not stored" by an error).
fn storm(m: &Mem, seed: u64, kill: bool, hits: std::ops::Range<usize>) -> (Vec<usize>, Vec<usize>) {
    let (mut r, mut run, mut next, end) = (Rng(seed), Vec::<Running>::new(), hits.start, hits.end);
    let (mut stored, mut unsure) = (vec![], vec![]);
    let (mut started, mut begun) = (0u64, std::collections::HashMap::new());
    m.now.set(m.now.get().max(T));
    while next < end || !run.is_empty() {
        while run.len() < 8 && next < end {
            started += 1;
            let e = env(m.now.get(), seed << 20 | started);
            let (id, job) = match r.below(10) {
                0..=5 => { next += 1; (next - 1, http(e, hit(next - 1))) }
                6..=8 => (usize::MAX, compact(e)),
                _ => { begun.insert(started, stored.len()); (OTHER + started as usize, http(e, overview())) }
            };
            run.push(Running::new(id, job));
        }
        m.now.set(m.now.get() + 1000);
        let i = r.below(run.len());
        if kill && r.below(400) == 0 {
            // the platform stops the instance: whatever it had asked for may have happened
            let mut x = run.swap_remove(i);
            for (_, op) in x.todo.drain(..) {
                if r.below(2) == 0 { let _ = m.one(op); }
            }
            if x.id < OTHER { unsure.push(x.id) }
            continue;
        }
        if let Some(o) = run[i].go(m, &mut r) {
            let x = run.swap_remove(i);
            match o {
                Out::Http(a) if x.id < OTHER => {
                    let j = J::parse(&a.body).unwrap();
                    if j.b("ok") { stored.push(x.id) } else if j.s("reason") == "unavailable" || a.status == 500 { unsure.push(x.id) }
                }
                Out::Http(a) if a.status == 200 => {
                    // a consistent moment: all that was confirmed before it began, nothing that was not sent yet
                    let n = views(&json(&a)) + json(&a).get("agents").map_or(0, |g| g.i("hits"));
                    let least = begun[&((x.id - OTHER) as u64)] as i64;
                    assert!((least..=next as i64).contains(&n), "an answer with {n} hits: {least} were stored before, {next} sent");
                }
                Out::Http(a) => assert!(m.faults.get() > 0, "{}", String::from_utf8_lossy(&a.body)),
                Out::Step => {}
            }
        }
    }
    (stored, unsure)
}
/// what is stored: exactly what the manifest names, once the grace time is over
fn no_leftovers(m: &Mem, seed: u64) {
    m.now.set(m.now.get() + 60_000_000);
    let e = env(m.now.get(), seed);
    Job::new(|io| async move {
        let s = Site { host: "a.test".into(), env: e, io: &io };
        s.tick(T + DAY / 2, true).await.unwrap();
        s.gc(30_000_000).await.unwrap();
        s.check().await.unwrap();
    }).drive(m);
    let man = Manifest::read(&m.manifest("a.test").unwrap()).unwrap();
    let named = man.objects(&|p| Ok(m.get(&format!("sites/a.test/{p}")).ok_or(p)?.to_vec())).unwrap();
    assert_eq!(m.keys("/seg/").len() + m.keys("/tab/").len(), named.len(), "objects nobody names");
}

#[test]
fn any_order_gives_the_same_answers() {
    let want = reference();
    let mut lost = 0;
    for seed in 1..=12 {
        let m = Mem::seeded(seed);
        let (_, unsure) = storm(&m, seed, false, 0..HITS);
        assert!(unsure.is_empty());
        assert_eq!(plain(json(&ask(&m, 1, overview()))), want, "seed {seed}: before the last steps");
        finish(&m, seed << 40);
        assert_eq!(m.log_len("a.test"), 0);
        assert_eq!(plain(json(&ask(&m, 2, overview()))), want, "seed {seed}");
        no_leftovers(&m, seed);
        assert_eq!(plain(json(&ask(&m, 3, overview()))), want, "seed {seed}: after the cleaning");
        lost += m.lost.get();
    }
    println!("{lost} lost compare-and-swaps in 12 runs");
    assert!(lost > 50, "the instances never got in each other's way");
}

#[test]
fn errors_and_stopped_instances_lose_nothing() {
    for seed in 1..=12 {
        let m = Mem::seeded(seed);
        m.faults.set(15);
        let (stored, unsure) = storm(&m, seed, true, 0..HITS);
        m.faults.set(0);
        finish(&m, seed << 40);
        no_leftovers(&m, seed);
        let o = json(&ask(&m, 1, overview()));
        let n = views(&o) + o.get("agents").map_or(0, |g| g.i("hits"));
        assert!((stored.len() as i64..=(stored.len() + unsure.len()) as i64).contains(&n), "seed {seed}: {n} stored, {} confirmed, {} unsure", stored.len(), unsure.len());
        assert!(!unsure.is_empty());
    }
}

fn drop_salts(m: &Mem, seed: u64) {
    let e = env(m.now.get(), seed);
    Job::new(|io| async move { Site { host: "a.test".into(), env: e, io: &io }.drop_salts(T).await.unwrap() }).drive(m);
}
fn stats(m: &Mem) -> J {
    let e = env(m.now.get(), 3);
    Job::new(|io| async move { Site { host: "a.test".into(), env: e, io: &io }.stats().await.unwrap() }).drive(m)
}
/// every event of the test's days with its visitor and session, these numbered in the order they appear
fn rows(m: &Mem) -> Vec<String> {
    let (mut seen, mut out) = (std::collections::HashMap::new(), vec![]);
    for day in 8..=13 {
        let a = ask(m, 4, req("GET", &format!("/_a/api/v1/raw/a.test/2026-11-{day:02}.ndjson"), String::new(), 0, 0));
        assert_eq!(a.status, 200);
        for l in a.body.split(|b| *b == b'\n').filter(|l| !l.is_empty()) {
            let mut j = J::parse(l).unwrap();
            for k in ["visitor", "session"] {
                let n = seen.len();
                j = j.clone().with(k, *seen.entry(j.s(k).to_string()).or_insert(n) as i64);
            }
            out.push(j.to_string());
        }
    }
    out
}

/// Views for days whose salt is deleted, while those days forget their visitors' ids: none is lost, and no visitor
/// is counted twice or taken for another one. The reference keeps everything in the log, so it forgets nothing.
#[test]
fn late_views_after_the_ids_are_gone() {
    let late = HITS + 200;
    let r = Mem::default();
    r.now.set(T);
    (0..HITS).for_each(|n| drop(ask(&r, n as u64, hit(n))));
    let early = (plain(json(&ask(&r, 1, overview()))), rows(&r));
    drop_salts(&r, 998);
    (HITS..late).for_each(|n| drop(ask(&r, n as u64, hit(n))));
    let want = (plain(json(&ask(&r, 1, overview()))), rows(&r));
    for seed in 1..=12 {
        let m = Mem::seeded(seed);
        storm(&m, seed, false, 0..HITS);
        if seed % 3 > 0 {
            finish(&m, seed << 40);
            assert_eq!(stats(&m).i("forgot"), 0, "a salt is still there");
        }
        drop_salts(&m, 997);
        if seed % 3 > 1 {
            finish(&m, seed << 41);
            assert!(stats(&m).i("forgot") > 2);
            assert!((plain(json(&ask(&m, 1, overview()))), rows(&m)) == early, "seed {seed}: after forgetting");
        }
        storm(&m, seed + 100, false, HITS..late);
        assert!((plain(json(&ask(&m, 2, overview()))), rows(&m)) == want, "seed {seed}: late views");
        finish(&m, seed << 42);
        drop_salts(&m, 996); // those the late views made
        finish(&m, seed << 43);
        assert!(stats(&m).i("forgot") > 2);
        assert!((plain(json(&ask(&m, 3, overview()))), rows(&m)) == want, "seed {seed}: all forgotten");
        no_leftovers(&m, seed);
    }
}

/// Edits of one document at the same moment: every one counts.
#[test]
fn edits_at_once() {
    for seed in 1..=20 {
        let (m, mut r) = (Mem::seeded(seed), Rng(seed));
        m.now.set(T);
        let note = |n: usize| req("POST", "/_a/api/v1/annotations?site=a.test", format!(r#"{{"date":"2026-11-{:02}","text":"note {n}"}}"#, n + 1), 0, 0);
        let token = |n: usize| req("POST", "/_a/api/tokens", format!(r#"{{"name":"agent {n}"}}"#), 0, 0);
        let mut run: Vec<Running> = (0..6).flat_map(|n| [http(env(T, seed * 100 + n), note(n as usize)), http(env(T, seed * 100 + 50 + n), token(n as usize))]).map(|j| Running::new(0, j)).collect();
        while !run.is_empty() {
            let i = r.below(run.len());
            if let Some(Out::Http(a)) = run[i].go(&m, &mut r) {
                assert!(a.status < 300, "{}", String::from_utf8_lossy(&a.body));
                run.swap_remove(i);
            }
        }
        let notes = json(&ask(&m, 1, req("GET", "/_a/api/v1/annotations?site=a.test&from=2026-11-01&to=2026-11-30", String::new(), 0, 0)));
        let mut ids: Vec<i64> = notes.list("annotations").iter().map(|n| n.i("id")).collect();
        ids.sort();
        ids.dedup();
        assert_eq!(ids.len(), 6);
        assert_eq!(json(&ask(&m, 2, req("GET", "/_a/api/tokens", String::new(), 0, 0))).list("tokens").len(), 6);
    }
}

/// Round trips with an empty memory. Each costs the way to the database and back.
#[test]
fn few_round_trips() {
    let m = Mem::default();
    m.now.set(T);
    let trips = |q: &'static Req| {
        let mut x = Running::new(0, http(env(m.now.get(), 5), q));
        let mut r = Rng(1);
        loop {
            if let Some(Out::Http(a)) = x.go(&m, &mut r) {
                assert!(a.status < 300, "{}", String::from_utf8_lossy(&a.body));
                return x.batches;
            }
        }
    };
    (0..HITS - 40).for_each(|n| drop(ask(&m, n as u64, hit(n))));
    finish(&m, 77);
    (HITS - 40..HITS).for_each(|n| drop(ask(&m, n as u64, hit(n))));
    let filtered = req("POST", "/_a/api/v1/overview", format!(r#"{{"site":"a.test","from":"2026-11-01","to":"2026-11-14","now":{},"filters":[{{"dim":"country","value":"DE"}}]}}"#, T + DAY / 2), 0, 0);
    let list = req("POST", "/_a/api/v1/list", format!(r#"{{"site":"a.test","from":"2026-11-01","to":"2026-11-14","now":{},"dim":"path"}}"#, T + DAY / 2), 0, 0);
    let raw = req("GET", "/_a/api/v1/raw/a.test/2026-11-12.ndjson.gz", String::new(), 0, 0);
    for (name, q, most) in [("a page view", hit(1), 2), ("the dashboard", overview(), 4), ("the dashboard, filtered", filtered, 4), ("a list", list, 3), ("a raw day", raw, 3)] {
        let n = trips(q);
        println!("{name}: {n} round trips");
        assert!(n <= most, "{name}: {n} round trips, expected at most {most}");
    }
}

/// Finished days are answered from their totals, not worked out from their rows again: the answers would be the same,
/// only slow, so no other test would notice.
#[test]
fn finished_days_are_read_from_their_totals() {
    let m = Mem::default();
    m.now.set(T);
    let (mut r, mut events) = (Rng(1), Vec::new());
    for n in 0..20_000 {
        let ts = T - 2 * DAY - r.below(6) as i64 * DAY + n * 1_000_000; // six days, all finished
        let tag = if r.below(10) == 0 { "?utm_medium=email" } else { "" };
        let body = format!(r#"{{"d":"a.test","u":"https://a.test/{}{tag}","r":"https://{}.example/","s":"desktop"}}"#, r.below(40), r.below(20));
        events.push(obj! {"ts": ts, "ip": format!("10.0.{}.{}", r.below(8), r.below(250)), "country": "DE", "city": "", "ua": UA, "body": body});
    }
    let mut e = Env::new(T, [7; 32], env(T, 1).cfg, Box::leak(Box::new(Cache::new(16 << 20))), &WORDS, &|_| {});
    e.test = true;
    let e: &'static Env<'static> = Box::leak(Box::new(e));
    for part in events.chunks(5000) {
        json(&hbapp::api::handle(e, req("POST", "/_a/api/test/bulk", J::Arr(part.to_vec()).to_string(), 0, 0)).drive(&m));
    }
    while Job::new(|io| async move { Site { host: "a.test".into(), env: e, io: &io }.tick(T + DAY / 2, true).await.unwrap() }).drive(&m).is_some() {}
    let stored: usize = m.keys("/seg/").iter().map(|k| m.get(k).unwrap().len()).sum();
    let read = |q: &'static Req| {
        let before = m.read.get();
        assert_eq!(views(&json(&hbapp::api::handle(e, q).drive(&m))), 20_000);
        m.read.get() - before
    };
    let (first, second) = (read(overview()), read(overview()));
    println!("{stored} bytes stored, {first} read for the first dashboard, {second} for the second");
    assert!(first * 5 < stored && second * 20 < stored, "{first} and {second} bytes read of {stored}");
}

/// The crate reads no clock, file, socket or thread: a source check, since nothing in the language forbids it.
#[test]
fn no_host_inside() {
    for f in std::fs::read_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/src")).unwrap() {
        let p = f.unwrap().path();
        let s = std::fs::read_to_string(&p).unwrap();
        for w in ["std::fs", "std::net", "std::io", "std::thread", "std::time", "std::env", "std::process", "std::os", "println!", "Zoned::now", "Timestamp::now", "TimeZone::system", "HashMap::new().keys", "async fn main"] {
            assert!(!s.contains(w), "{}: {w}", p.display());
        }
    }
}
