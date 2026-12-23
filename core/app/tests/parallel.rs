//! The same answers to the byte whatever the number of threads. Which thread does what is chance, so every question is
//! asked several times. `node targets/vps/test/planted.mjs parallel` shows that this notices mistakes.
mod mem;
use hbapp::crew::Crew;
use hbapp::env::{Cache, Config, Env, Tuning, Words};
use hbapp::http::Req;
use hbapp::js::{sha256_hex, J};
use hbapp::obj;
use hbapp::site::Site;
use hbapp::store::Job;
use mem::{Mem, Rng};
use std::sync::atomic::{AtomicUsize, Ordering};

const T: i64 = 1_794_564_420_000_000;
const DAY: i64 = 86_400_000_000;
const WORDS: Words = Words { token: "", owner_key: "", log: "" };
const UAS: [&str; 3] = [
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
];

struct Threads(usize, AtomicUsize);
impl Crew for Threads {
    fn size(&self) -> usize {
        self.0
    }
    fn all(&self, most: usize, work: &(dyn Fn() + Sync)) {
        assert!(most <= self.0);
        self.1.fetch_max(most, Ordering::Relaxed);
        std::thread::scope(|s| {
            (1..most).for_each(|_| drop(s.spawn(work)));
            work()
        })
    }
}

fn ask(m: &Mem, crew: &Threads, method: &str, path: &str, body: String) -> Vec<u8> {
    let cfg = Config { sites: vec!["a.test".into()], tz: "Europe/Berlin".into(), public: false, owner_sha256: sha256_hex(b"key"), url_params: vec![] };
    let cache = Cache::new(16 << 20);
    let mut e = Env::new(T, [7; 32], &cfg, &cache, &WORDS, &|s| panic!("{s}"));
    (e.test, e.crew, e.tuning) = (true, crew, Tuning { segment: 900, grain: 1, ..Tuning::default() });
    let headers = [("authorization", "Bearer key"), ("host", "a.test")].map(|(k, v)| (k.to_string(), v.to_string())).into();
    let q = Req { method: method.into(), path: path.into(), headers, body: body.into_bytes(), ..Req::default() };
    if method == "TICK" {
        let e = &e;
        while Job::new(|io| async move { Site { host: "a.test".into(), env: e, io: &io }.tick(T, true).await.unwrap() }).drive(m).is_some() {}
        return vec![];
    }
    let r = hbapp::api::handle(&e, &q).drive(m);
    assert_eq!(r.status, 200, "{path}: {}", String::from_utf8_lossy(&r.body));
    r.body
}

#[test]
fn any_number_of_threads_gives_the_same_answers() {
    let (m, one) = (Mem::default(), Threads(1, AtomicUsize::new(0)));
    m.now.set(T);
    // nine days: finished ones in one and in several segments, and today: some segments and a rest in the log
    let mut r = Rng(5);
    let mut hits: Vec<(i64, J)> = (0..12_000).map(|n| {
        let day = [0, 0, 0, 1, 1, 2, 3, 4, 5, 6, 7, 8][n % 12];
        let ts = if day == 0 { T - r.below(41_000_000) as i64 * 1000 } else { (T / DAY - day) * DAY + r.below(86_400_000) as i64 * 1000 };
        let who = r.below(1500);
        let (path, name) = (r.below(60), if r.below(12) == 0 { r#","n":"signup""# } else { "" });
        let tag = if r.below(9) == 0 { "?utm_medium=email&utm_source=letter" } else { "" };
        let body = format!(r#"{{"d":"a.test","u":"https://a.test/p{path}{tag}","r":"https://{}.example/","s":"desktop","t":"Page {path}"{name}}}"#, r.below(25));
        (ts, obj! {"ts": ts, "ip": format!("10.0.{}.{}", who >> 8, who & 255), "country": ["DE", "GE", "US", "FR"][who % 4], "city": "", "ua": UAS[who % 3], "body": body})
    }).collect();
    hits.sort_by_key(|h| h.0);
    let hits: Vec<J> = hits.into_iter().map(|h| h.1).collect();
    for part in hits[..11_500].chunks(700) {
        ask(&m, &one, "POST", "/_a/api/test/bulk", J::Arr(part.to_vec()).to_string());
        ask(&m, &one, "TICK", "", String::new());
    }
    ask(&m, &one, "POST", "/_a/api/test/bulk", J::Arr(hits[11_500..].to_vec()).to_string());
    assert!(m.log_len("a.test") >= 500);

    let de = r#""filters":[{"dim":"country","value":"DE"}]"#;
    let mut asked: Vec<(&str, String)> = Vec::new();
    for range in [r#""period":"today""#, r#""period":"7d""#, r#""period":"30d","rt":true"#, r#""period":"all""#, r#""from":"2026-11-08","to":"2026-11-10""#] {
        asked.push(("/_a/api/v1/overview", format!("{{{range}}}")));
        asked.push(("/_a/api/v1/overview", format!("{{{range},{de}}}")));
        asked.push(("/_a/api/v1/overview", format!(r#"{{{range},"filters":[{{"dim":"path","value":"/p7"}},{{"dim":"browser","value":"Firefox"}}]}}"#)));
        for dim in ["path", "exit_page", "channel", "utm_medium", "event_name", "city"] {
            asked.push(("/_a/api/v1/list", format!(r#"{{{range},"dim":"{dim}",{de}}}"#).replace(r#","rt":true"#, "")));
        }
    }
    let many = [2, 3, 8].map(|n| Threads(n, AtomicUsize::new(0)));
    for (path, body) in &asked {
        let want = ask(&m, &one, "POST", path, body.clone());
        for crew in many.iter().chain(&many) {
            let got = ask(&m, crew, "POST", path, body.clone());
            assert!(got == want, "{} threads, {path} {body}:\n{}\nnot\n{}", crew.0, String::from_utf8_lossy(&got), String::from_utf8_lossy(&want));
        }
    }
    let views = J::parse(&ask(&m, &one, "POST", "/_a/api/v1/overview", r#"{"period":"all"}"#.into())).unwrap().get("totals").unwrap().i("pageviews");
    assert!(views > 10_000, "{views}");
    assert!(many.iter().all(|c| c.1.load(Ordering::Relaxed) == c.0), "the threads had nothing to do");
}
