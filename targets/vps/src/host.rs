//! What turns the core (core/app) into a server: the settings, the clock and randomness, the dashboard's files, who sent
//! a request, and the background work.
use crate::config::{self, Config};
use crate::geo::{bot_network, Geo};
use crate::http::{App, Body, Resp};
use crate::store::{Disk, Failed, Later};
use crate::time::now_us;
use crate::{files, js};
use hbapp::crew::Crew;
use hbapp::env::{Cache, Env, Tuning, Words};
use hbapp::http::{Client, Req};
use hbapp::site::Site;
use hbapp::store::{Job, Store};
use hbapp::Res;
use std::collections::BTreeSet;
use std::net::IpAddr;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, SemaphorePermit};

/// parsed tables, filtered days, the last raw files
const CACHE: usize = 16 << 20;
pub const WORDS: Words = Words { token: "humble token", owner_key: "`humble setup` printed it once; `humble key` makes a new one", log: "the server's log" };

const FILES: [(&str, &str, &[u8]); 5] = [
    ("/", "text/html; charset=utf-8", include_bytes!("../assets/index.html.gz")),
    ("/script.js", "text/javascript; charset=utf-8", include_bytes!("../assets/script.js.gz")),
    ("/links.js", "text/javascript; charset=utf-8", include_bytes!("../assets/links.js.gz")),
    ("/llms.txt", "text/plain; charset=utf-8", include_bytes!("../assets/llms.txt.gz")),
    ("/skill.md", "text/markdown; charset=utf-8", include_bytes!("../assets/skill.md.gz")),
];

pub struct Host {
    data: std::path::PathBuf,
    cfg: RwLock<Arc<Config>>,
    disk: Disk,
    cache: Cache,
    geo: Geo,
    tuning: Tuning,
    /// tests only (HUMBLE_TEST_MODE=1): X-Test-* headers, ?now= and /api/test/*
    test: bool,
    accept: bool,
    warned: AtomicBool,
    /// one compaction step at a time, so that leftovers of a failed one can be deleted at once
    steps: Mutex<()>,
    /// tests: sites without compaction by itself
    paused: Mutex<BTreeSet<String>>,
    gate: Gate,
}

/// At most one thread per core works on questions, however many are asked: more would only cost memory. A question that
/// is worth several takes the cores nobody uses at that moment, and none if there are none. Page views come first: each
/// one being worked on counts as a core in use. One that waits for the disk uses none.
struct Gate {
    free: Arc<Semaphore>,
    views: AtomicUsize,
}
struct View<'a>(&'a Gate);
impl Gate {
    fn new(cores: usize) -> Gate {
        Gate { free: Arc::new(Semaphore::new(cores)), views: AtomicUsize::new(0) }
    }
    fn unused(&self) -> usize {
        self.free.available_permits().saturating_sub(self.views.load(Ordering::Relaxed))
    }
    fn helper(&self) -> Option<SemaphorePermit<'_>> {
        if self.unused() > 0 { self.free.try_acquire().ok() } else { None }
    }
    fn view(&self) -> View<'_> {
        self.views.fetch_add(1, Ordering::Relaxed);
        View(self)
    }
}
impl Drop for View<'_> {
    fn drop(&mut self) {
        self.0.views.fetch_sub(1, Ordering::Relaxed);
    }
}
impl Crew for Gate {
    fn size(&self) -> usize {
        1 + self.unused()
    }
    fn all(&self, most: usize, work: &(dyn Fn() + Sync)) {
        std::thread::scope(|s| {
            for pass in (1..most).map_while(|_| self.helper()) {
                // no thread to be had: the others do its part
                let _ = std::thread::Builder::new().name("helper".into()).stack_size(1 << 20).spawn_scoped(s, move || {
                    let _pass = pass;
                    work()
                });
            }
            work()
        })
    }
}

impl App for Host {
    fn is_view(&self, req: &Req) -> bool {
        req.method == "POST" && req.route() == "/api/event"
    }
    async fn view(&self, req: &mut Req, peer: IpAddr) -> Resp {
        let (r, ticket) = {
            let _busy = self.gate.view();
            let d = Later(&self.disk, None.into());
            (self.handle(req, peer, &d), d.1.into_inner())
        };
        match ticket {
            Some(t) => match t.wait().await {
                Ok(()) => r,
                Err(e) => self.handle(req, peer, &Failed(&self.disk, e.clone())),
            },
            None => r,
        }
    }
    async fn permit(&self, req: &Req) -> Option<OwnedSemaphorePermit> {
        let path = req.route();
        let heavy = path.starts_with("/api/v1/") || matches!(path, "/api/mcp" | "/api/query" | "/api/realtime");
        if heavy { self.gate.free.clone().acquire_owned().await.ok() } else { None }
    }
    fn answer(&self, req: &mut Req, peer: IpAddr) -> Resp {
        self.handle(req, peer, &self.disk)
    }
}

fn log(s: &str) {
    eprintln!("{s}");
}
pub fn env<'a>(cfg: &'a hbapp::env::Config, cache: &'a Cache) -> Env<'a> {
    Env::new(now_us(), files::random(), cfg, cache, &WORDS, &log)
}

impl Host {
    pub fn open(data: &Path, cfg: Config, accept: bool) -> Result<Host, String> {
        let mut tuning = Tuning::default();
        if cfg!(feature = "faults") {
            tuning.grace = 0;
            tuning.segment = std::env::var("HUMBLE_M").ok().and_then(|m| m.parse().ok()).unwrap_or(tuning.segment);
        }
        let h = Host {
            geo: Geo::open(data)?, disk: Disk::new(data), cfg: RwLock::new(Arc::new(cfg.clone())), cache: Cache::new(CACHE), tuning, test: std::env::var("HUMBLE_TEST_MODE").as_deref() == Ok("1"), accept,
            warned: false.into(), steps: Mutex::new(()), paused: Mutex::default(), gate: Gate::new(std::thread::available_parallelism().map_or(2, |n| n.get())), data: data.into(),
        };
        h.open_sites(&cfg)?;
        Ok(h)
    }
    fn open_sites(&self, cfg: &Config) -> Result<(), String> {
        for h in &cfg.core.sites {
            if self.disk.open(h, self.accept)? {
                let r = self.on(cfg, h, |s| Box::pin(async move {
                    s.check().await?;
                    s.gc(0).await
                }));
                if let Err(e) = r {
                    self.disk.close(h);
                    return Err(e.to_string());
                }
            }
        }
        Ok(())
    }
    /// something to do with one site
    fn on<T>(&self, cfg: &Config, host: &str, f: impl for<'a> FnOnce(&'a Site<'a>) -> std::pin::Pin<Box<dyn std::future::Future<Output = Res<T>> + 'a>>) -> Res<T> {
        let mut e = env(&cfg.core, &self.cache);
        e.tuning = self.tuning;
        let e = &e;
        Job::new(|io| async move { f(&Site { host: host.into(), env: e, io: &io }).await }).drive(&self.disk)
    }

    // ------------------------------------------------------------------------------------------ requests

    fn handle(&self, req: &mut Req, peer: IpAddr, disk: &dyn Store) -> Resp {
        let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| self.route(req, peer, disk)));
        r.unwrap_or_else(|_| {
            if self.disk.poisoned() || self.steps.is_poisoned() || self.cfg.is_poisoned() {
                eprintln!("stopping after the error above; the next start reads everything from the disk");
                std::process::exit(70);
            }
            Resp::new(500, b"{\"error\":\"internal error\"}".to_vec()).with("content-type", "application/json")
        })
    }
    fn route(&self, req: &mut Req, peer: IpAddr, disk: &dyn Store) -> Resp {
        let cfg = self.cfg.read().unwrap().clone();
        if matches!(&req.path[..], "/" | "/_a") {
            let q = if req.query.is_empty() { String::new() } else { format!("?{}", req.query) };
            return Resp::new(301, vec![]).with("location", format!("/_a/{q}"));
        }
        let path = req.route().to_string();
        if !path.starts_with("/api/") {
            return file(req, &path);
        }
        let trusted = cfg.trusted(peer);
        let proto = req.header("x-forwarded-proto").filter(|p| trusted && matches!(*p, "http" | "https")).unwrap_or("http");
        req.origin = format!("{proto}://{}", req.header("host").unwrap_or(&cfg.core.sites[0]));
        if path == "/api/event" && req.method == "POST" {
            req.client = self.client(&cfg, req, peer, trusted);
        }
        let _one = (path == "/api/compact").then(|| self.steps.lock().unwrap());
        let mut e = env(&cfg.core, &self.cache);
        (e.test, e.tuning, e.crew) = (self.test, self.tuning, &self.gate);
        let r = hbapp::api::handle(&e, req).drive(disk);
        if self.test && path == "/api/test/pause" && r.status == 200 {
            let host = req.param("site").unwrap_or_else(|| cfg.core.sites[0].clone());
            let mut p = self.paused.lock().unwrap();
            if req.param("on").as_deref() == Some("1") { p.insert(host); } else { p.remove(&host); }
        }
        r.into()
    }
    fn client(&self, cfg: &Config, req: &Req, peer: IpAddr, trusted: bool) -> Client {
        let addr = self.address(cfg, req, peer, trusted);
        if !self.test {
            let (country, city) = self.geo.place(addr);
            return Client { ip: addr.to_string(), country, city, bot_network: bot_network(&cfg.bot_networks, addr) };
        }
        let given = |k: &str| req.header(k).map(String::from);
        let place = if given("x-test-country").is_some() { Default::default() } else { self.geo.place(addr) };
        // the tests name a network by its number
        let n = req.header("x-test-asn").unwrap_or("0");
        let cloud = matches!(n, "16509" | "14618" | "396982" | "8075");
        let hosting = matches!(n, "24940" | "9009" | "14061" | "16276");
        Client {
            ip: given("x-test-ip").unwrap_or_else(|| addr.to_string()), country: given("x-test-country").unwrap_or(place.0), city: given("x-test-city").unwrap_or(place.1),
            bot_network: cfg.bot_networks != "off" && (cloud || cfg.bot_networks == "strict" && hosting),
        }
    }
    /// the visitor's address: what the nearest proxy we trust saw
    fn address(&self, cfg: &Config, req: &Req, peer: IpAddr, trusted: bool) -> IpAddr {
        if !trusted {
            return peer;
        }
        let parse = |s: &str| {
            let s = s.trim().trim_matches('"');
            s.parse::<IpAddr>().ok().or_else(|| s.parse::<std::net::SocketAddr>().ok().map(|a| a.ip())).or_else(|| s.strip_prefix('[')?.split(']').next()?.parse().ok()).map(|i| i.to_canonical())
        };
        let list = req.header_list("x-forwarded-for");
        let mut last = None;
        for a in list.split(',').rev().map_while(parse) {
            last = Some(a);
            if !cfg.trusted(a) {
                break;
            }
        }
        last.or_else(|| req.header("x-real-ip").and_then(parse)).unwrap_or_else(|| {
            if !self.test && !self.warned.swap(true, Ordering::Relaxed) {
                eprintln!("warning: a page view came without X-Forwarded-For: every visitor looks like one address. Set the header in the web server (see docs/VPS.md).");
            }
            peer
        })
    }

    // ------------------------------------------------------------------------------------------ background

    /// Once a second: a changed config.json, compaction; every ten minutes: old salts.
    pub fn maintain(&self) {
        let stamp = || std::fs::metadata(config::path(&self.data)).ok().map(|m| (m.modified().ok(), m.len()));
        let mut seen = stamp();
        let mut wait: std::collections::BTreeMap<String, Instant> = Default::default();
        let mut salts: Option<Instant> = None;
        loop {
            std::thread::sleep(Duration::from_secs(1));
            let s = stamp();
            if s != seen {
                seen = s;
                match Config::load(&self.data).and_then(|c| self.open_sites(&c).map(|_| c)) {
                    Ok(c) => {
                        *self.cfg.write().unwrap() = Arc::new(c);
                        println!("config.json read again");
                    }
                    Err(e) => eprintln!("config.json is not used, the last good one stays: {e}"),
                }
            }
            let cfg = self.cfg.read().unwrap().clone();
            // test data lives in the past: its salts must stay
            let old_salts = !self.test && salts.is_none_or(|t| t.elapsed() >= Duration::from_secs(600));
            if old_salts {
                salts = Some(Instant::now());
            }
            for h in &cfg.core.sites {
                if old_salts {
                    if let Err(e) = self.on(&cfg, h, |s| Box::pin(s.drop_salts())) {
                        eprintln!("{h}: cannot delete an old salt: {e}");
                    }
                }
                if self.paused.lock().unwrap().contains(h) || wait.get(h).is_some_and(|t| *t > Instant::now()) {
                    continue;
                }
                let _one = self.steps.lock().unwrap();
                let r = loop {
                    match self.on(&cfg, h, |s| Box::pin(s.tick(s.env.now, false))) {
                        Ok(Some(_)) => {}
                        r => break r,
                    }
                };
                if let Err(e) = r {
                    // nothing was changed; the log still has it all
                    eprintln!("{h}: compaction failed, next try in 30 s: {e}");
                    wait.insert(h.clone(), Instant::now() + Duration::from_secs(30));
                    let _ = self.on(&cfg, h, |s| Box::pin(s.gc(0)));
                }
            }
        }
    }
}

fn file(req: &Req, path: &str) -> Resp {
    let path = if path == "/index.html" { "/" } else { path };
    let Some((_, kind, gz)) = FILES.iter().find(|f| f.0 == path) else { return Resp::new(404, b"not found".to_vec()).with("content-type", "text/plain") };
    if req.method != "GET" && req.method != "HEAD" {
        return Resp::new(405, vec![]).with("allow", "GET, HEAD");
    }
    let etag = format!("\"{}\"", &js::sha256_hex(gz)[..16]);
    let same = req.header_list("if-none-match").split(',').any(|e| e.trim().trim_start_matches("W/") == etag);
    let r = Resp { status: if same { 304 } else { 200 }, headers: vec![], body: Body::Gz(gz) };
    r.with("content-type", *kind).with("etag", etag).with("cache-control", "public, max-age=0, must-revalidate").with("x-robots-tag", "noindex").with("x-content-type-options", "nosniff")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn helpers_take_only_the_cores_nobody_needs() {
        let g = Gate::new(4);
        let threads = |most| {
            let n = AtomicUsize::new(0);
            g.all(most, &|| {
                n.fetch_add(1, Ordering::Relaxed);
                // a helper that is done gives its core to the next one
                std::thread::sleep(Duration::from_millis(50));
            });
            n.into_inner()
        };
        let one = g.helper().unwrap();
        assert_eq!((threads(1), threads(3), threads(9), g.size()), (1, 3, 4, 4));
        let two = g.helper().unwrap();
        assert_eq!(threads(9), 3);
        let views: Vec<_> = (0..2).map(|_| g.view()).collect();
        assert_eq!((threads(9), g.size()), (1, 1));
        drop((two, views));
        assert_eq!(threads(9), 4);
        drop(one);
        assert_eq!(g.free.available_permits(), 4);
    }
}
