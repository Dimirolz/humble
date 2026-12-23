//! The HTTP routes: the paths, checks and answers of src/adapters/cloudflare/do.ts, agent.ts and notes.ts.
use crate::config::Config;
use crate::core::{self, fail, op, Fail, Res, E};
use crate::geo::{bot_network, Geo};
use crate::http::{Body, Req, Resp};
use crate::js::{cmp16, len16, strs, unuri, uri, J};
use crate::keys::{can, parse_scope, Keys, Who, SCOPES};
use crate::serve::{serve, Ask, Opts};
use crate::site::{Side, Site, SLOT_US};
use crate::time::{add_days, is_date, local_date, local_midnight, now_us, valid_tz, DAY_US};
use crate::{mcp, notes, obj, raw, traffic, v1};
use std::collections::BTreeMap;
use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};

type Map = BTreeMap<String, Arc<Site>>;
/// the files of the last few raw days: DuckDB may ask for one file three times
type RawCache = Vec<(String, Arc<(Vec<u8>, usize)>)>;

pub struct App {
    pub data: PathBuf,
    pub cfg: RwLock<Arc<Config>>,
    pub sites: RwLock<Map>,
    pub keys: Keys,
    pub geo: Geo,
    /// tests only (HUMBLE_TEST_MODE=1): X-Test-* headers, ?now= and /api/test/*
    pub test: bool,
    pub accept: bool,
    pub raw: Mutex<RawCache>,
    pub warned: AtomicBool,
}

const PUBLIC_PATHS: [&str; 5] = ["/api/v1/config", "/api/v1/sites", "/api/v1/overview", "/api/v1/list", "/api/v1/realtime"];
const ZERO_SALT: &str = "00000000000000000000000000000000";
const MAX_EVENT: usize = 16_384;
const RAW_CACHE: usize = 8 << 20;

const FILES: [(&str, &str, &[u8]); 5] = [
    ("/", "text/html; charset=utf-8", include_bytes!("../assets/index.html.gz")),
    ("/script.js", "text/javascript; charset=utf-8", include_bytes!("../assets/script.js.gz")),
    ("/links.js", "text/javascript; charset=utf-8", include_bytes!("../assets/links.js.gz")),
    ("/llms.txt", "text/plain; charset=utf-8", include_bytes!("../assets/llms.txt.gz")),
    ("/skill.md", "text/markdown; charset=utf-8", include_bytes!("../assets/skill.md.gz")),
];

pub fn json(status: u16, v: &J) -> Resp {
    Resp::new(status, v.to_string().into_bytes()).with("content-type", "application/json")
}
fn error(status: u16, m: &str) -> Resp {
    json(status, &obj! {"error": m})
}
fn cors(mut r: Resp, methods: &str) -> Resp {
    for (k, v) in [("access-control-allow-origin", "*"), ("access-control-allow-headers", "authorization, content-type, range, mcp-protocol-version, mcp-session-id"), ("access-control-allow-methods", methods), ("access-control-expose-headers", "content-range")] {
        r = r.with(k, v);
    }
    r
}

/// one request in the context of the configuration of its moment
pub struct Ctx<'a> {
    pub app: &'a App,
    pub cfg: Arc<Config>,
    pub req: &'a Req,
    /// the path without the /_a prefix
    path: String,
    pub now: i64,
    trusted: bool,
}

pub fn handle(app: &App, req: &Req) -> Resp {
    let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| route(app, req)));
    r.unwrap_or_else(|_| {
        // a panic while something was being changed: the disk is right, the memory may not be, so start over from it
        if app.sites.is_poisoned() || app.sites.read().is_ok_and(|m| m.values().any(|s| s.poisoned())) {
            eprintln!("stopping after the error above; the next start reads everything from the disk");
            std::process::exit(70);
        }
        error(500, "internal error")
    })
}
fn route(app: &App, req: &Req) -> Resp {
    let cfg = app.cfg.read().unwrap().clone();
    let trusted = cfg.trusted(req.peer);
    if matches!(&req.path[..], "/" | "/_a") {
        let q = if req.query.is_empty() { String::new() } else { format!("?{}", req.query) };
        return Resp::new(301, vec![]).with("location", format!("/_a/{q}"));
    }
    let path = req.path.strip_prefix("/_a").filter(|p| p.starts_with('/')).unwrap_or(&req.path).to_string();
    if !path.starts_with("/api/") {
        return file(req, &path);
    }
    let mut c = Ctx { app, cfg, req, path, now: now_us(), trusted };
    if app.test && c.path != "/api/event" {
        if let Some(n) = req.param("now").and_then(|n| n.parse::<f64>().ok()).filter(|n| n.is_finite()) {
            c.now = n as i64;
        }
    }
    let r = if req.method == "OPTIONS" { Ok(Resp::new(204, vec![])) } else { c.api() };
    let r = r.unwrap_or_else(|e| match e {
        E::Bad(m) => error(400, &m),
        E::Internal(m) => {
            eprintln!("{} {}: {m}", req.method, c.path);
            error(500, "internal error (see the server's log)")
        }
        E::Fail(f) => {
            let J::Obj(mut o) = f.json() else { unreachable!() };
            o.insert(0, ("error".into(), f.code.into()));
            json(f.status, &J::Obj(o))
        }
    });
    let r = if r.has("cache-control") || c.path == "/api/event" { r } else { r.with("cache-control", if PUBLIC_PATHS.contains(&&c.path[..]) || c.path == "/api/health" { "no-store" } else { "private, no-store" }) };
    cors(r, "GET, POST, PATCH, DELETE, OPTIONS").with("x-robots-tag", "noindex")
}

fn file(req: &Req, path: &str) -> Resp {
    let path = if path == "/index.html" { "/" } else { path };
    let Some((_, kind, gz)) = FILES.iter().find(|f| f.0 == path) else { return Resp::new(404, b"not found".to_vec()).with("content-type", "text/plain") };
    if req.method != "GET" && req.method != "HEAD" {
        return Resp::new(405, vec![]).with("allow", "GET, HEAD");
    }
    let etag = format!("\"{}\"", &crate::js::sha256_hex(gz)[..16]);
    let same = req.header_list("if-none-match").split(',').any(|e| e.trim().trim_start_matches("W/") == etag);
    let r = Resp { status: if same { 304 } else { 200 }, headers: vec![], body: Body::Gz(gz) };
    r.with("content-type", *kind).with("etag", etag).with("cache-control", "public, max-age=0, must-revalidate").with("x-robots-tag", "noindex").with("x-content-type-options", "nosniff")
}

fn bearer(req: &Req) -> Option<&str> {
    req.header("authorization").and_then(|h| h.strip_prefix("Bearer ")).map(str::trim)
}

impl Ctx<'_> {
    fn body(&self) -> Res<J> {
        self.req.json().map_err(|e| E::Bad(format!("the body is not JSON ({e})")))
    }
    /// whose key the request carries
    pub fn who(&self) -> Res<Option<Who>> {
        let k = bearer(self.req).map(String::from).or_else(|| self.req.param("key")).or_else(|| self.req.param("token")).unwrap_or_default();
        if self.cfg.owner(&k) {
            return Ok(Some(Who { role: "owner".into(), name: "owner".into(), id: None }));
        }
        self.app.keys.check(&k, now_us() / 1000)
    }
    /// scheme://host the client used
    pub fn origin(&self) -> String {
        let proto = self.req.header("x-forwarded-proto").filter(|p| self.trusted && matches!(*p, "http" | "https")).unwrap_or("http");
        format!("{proto}://{}", self.req.header("host").unwrap_or(&self.cfg.sites[0]))
    }
    pub fn hostname(&self) -> String {
        let h = self.req.header("host").unwrap_or("").to_ascii_lowercase();
        match h.rsplit_once(':') {
            Some((a, p)) if p.bytes().all(|c| c.is_ascii_digit()) => a.into(),
            _ => h,
        }
    }
    /// the visitor's address: what the nearest proxy we trust saw
    fn client(&self) -> IpAddr {
        if !self.trusted {
            return self.req.peer;
        }
        let parse = |s: &str| {
            let s = s.trim().trim_matches('"');
            s.parse::<IpAddr>().ok().or_else(|| s.parse::<std::net::SocketAddr>().ok().map(|a| a.ip())).or_else(|| s.strip_prefix('[')?.split(']').next()?.parse().ok()).map(|i| i.to_canonical())
        };
        let list = self.req.header_list("x-forwarded-for");
        let mut last = None;
        for a in list.split(',').rev().map_while(parse) {
            last = Some(a);
            if !self.cfg.trusted(a) {
                break;
            }
        }
        last.or_else(|| self.req.header("x-real-ip").and_then(parse)).unwrap_or_else(|| {
            if !self.app.test && !self.app.warned.swap(true, Ordering::Relaxed) {
                eprintln!("warning: a page view came through {} without X-Forwarded-For: every visitor looks like one address. Set the header in the web server (see docs/VPS.md).", self.req.peer);
            }
            self.req.peer
        })
    }
    pub fn site(&self, host: &str) -> Res<Arc<Site>> {
        if !self.cfg.sites.iter().any(|s| s == host) {
            return Err(E::Bad(if host.is_empty() { "site required" } else { "unknown site" }.into()));
        }
        self.app.sites.read().unwrap().get(host).cloned().ok_or_else(|| E::Internal(format!("the data of {host} could not be opened (see the server's log)")))
    }
    /// the site a request is about: named in it, else the page's own host, else the first
    fn site_of(&self) -> Res<Arc<Site>> {
        if let Some(q) = self.req.param("site").filter(|q| !q.is_empty()) {
            return self.site(&q);
        }
        if self.req.method != "GET" {
            if let Some(b) = self.req.json().ok().filter(J::is_obj) {
                if let Some(s) = b.get("site").and_then(J::str) {
                    return self.site(s);
                }
                if let Some(s) = b.list("queries").first().and_then(|q| q.get("site")).and_then(J::str) {
                    return self.site(s);
                }
            }
        }
        let h = self.hostname();
        self.site(if self.cfg.sites.contains(&h) { &h } else { &self.cfg.sites[0] })
    }

    fn api(&self) -> Res<Resp> {
        let (path, method) = (&self.path[..], &self.req.method[..]);
        match (path, method) {
            ("/api/event", "POST") => return self.event(),
            ("/api/health", _) => return Ok(json(200, &obj! {"ok": true, "core": core::call(op::INFO, &obj! {}, &[])?.0, "testMode": self.app.test})),
            ("/api/mcp", _) => return Ok(mcp::handle(self)),
            ("/api/auth", "GET") => {
                let Some(w) = self.who()? else { return fail(401, "unauthorized", "No valid key.", "Send Authorization: Bearer <owner key or read token>.") };
                return Ok(json(200, &obj! {"role": w.role, "sites": strs(&self.cfg.sites), "tz": &self.cfg.tz}));
            }
            _ => {}
        }
        if path == "/api/tokens" || path.starts_with("/api/tokens/") {
            return self.tokens();
        }
        if let Some(rest) = path.strip_prefix("/api/v1/annotations") {
            let id = rest.strip_prefix('/').filter(|i| (1..=12).contains(&i.len()) && i.bytes().all(|c| c.is_ascii_digit())).and_then(|i| i.parse::<i64>().ok());
            if rest.is_empty() || id.is_some() {
                return self.annotations(id);
            }
        }
        // the access rule: a public dashboard shows totals; everything else needs the owner's key, or a token with the right
        let raw = path.strip_prefix("/api/v1/raw/").and_then(raw_path);
        let owner = self.cfg.owner(&bearer(self.req).map(String::from).or_else(|| self.req.param("token")).unwrap_or_default());
        let open = self.cfg.public && PUBLIC_PATHS.contains(&path);
        if !owner && !open {
            let role = self.who()?.map(|w| w.role).filter(|r| r != "owner");
            if !role.is_some_and(|r| PUBLIC_PATHS.contains(&path) || (raw.is_some() && can(&r, "raw"))) {
                return Ok(error(401, "unauthorized"));
            }
        }
        if let Some((host, day, format)) = raw.filter(|_| method == "GET" || method == "HEAD") {
            return self.raw_day(&*self.site(&host)?, day, format);
        }
        let site = self.site_of()?;
        let q = |k: &str| self.req.param(k);
        match (path, method) {
            ("/api/compact", "POST") => {
                let steps = q("steps").and_then(|s| s.parse::<i64>().ok()).unwrap_or(1).clamp(1, 10_000);
                let (mut last, mut runs, mut more) = (("idle", 0), 0, true);
                let force = q("force").as_deref() == Some("1");
                site.settle();
                while runs < steps && more {
                    match site.tick(self.now, force)? {
                        Some(x) => last = x,
                        None => more = false,
                    }
                    runs += 1;
                }
                if !more {
                    last = ("idle", 0);
                }
                Ok(json(200, &obj! {"action": last.0, "events": last.1, "runs": runs, "more": more}))
            }
            ("/api/v1/config", "GET") => Ok(json(200, &v1::config(&site.host, &self.cfg.tz, self.now).with("sites", strs(&self.cfg.sites)))),
            ("/api/v1/sites", "GET") => {
                let l: Vec<J> = self.cfg.sites.iter().enumerate().map(|(i, h)| obj! {"host": h, "default": i == 0}).collect();
                Ok(json(200, &obj! {"sites": l, "tz": &self.cfg.tz}))
            }
            ("/api/v1/overview", "POST") => {
                let b = self.body()?;
                let r = v1::parse_overview(&b).map_err(E::Bad)?;
                let now = v1::read_now(b.get("now"), self.app.test).map_err(E::Bad)?.unwrap_or(self.now);
                let role = self.who()?.map(|w| w.role);
                let mut x = overview(&site, &r, &self.cfg.tz, now, role.is_some())?;
                if let Some(J::Obj(o)) = x.get("config") {
                    let mut c = J::Obj(o.clone()).with("sites", strs(&self.cfg.sites));
                    if let Some(r) = role.filter(|r| can(r, "annotate")) {
                        c.set("can_annotate", true);
                        if r == "owner" {
                            c.set("can_publish", true);
                        }
                    }
                    x.set("config", c);
                }
                Ok(json(200, &x))
            }
            ("/api/v1/list", "POST") => {
                let b = self.body()?;
                let r = v1::parse_list(&b).map_err(E::Bad)?;
                let now = v1::read_now(b.get("now"), self.app.test).map_err(E::Bad)?.unwrap_or(self.now);
                Ok(json(200, &list(&site, &r, &self.cfg.tz, now)?))
            }
            ("/api/v1/realtime", "GET") => Ok(json(200, &realtime(&site, self.now)?)),
            ("/api/v1/export", "GET") => {
                let day = q("day").filter(|d| is_date(d)).ok_or_else(|| E::Bad("day: a local date YYYY-MM-DD in the site's time zone".into()))?;
                let (s, n) = raw::export(&site, &day, &self.cfg.tz)?;
                Ok(Resp::new(200, s.into_bytes()).with("content-type", "application/x-ndjson; charset=utf-8").with("content-disposition", disposition(&format!("{}-{day}.ndjson", site.host))).with("x-events", n.to_string()).with("cache-control", "no-store"))
            }
            ("/api/query", "POST") => self.query(),
            ("/api/realtime", _) => {
                let r = serve(&site, &[], Ask { rt: Some(self.now), ..Ask::default() })?;
                Ok(json(200, &r.rt.unwrap_or(J::Null)))
            }
            _ if self.app.test && path.starts_with("/api/test/") => self.test(&site),
            _ => Ok(error(404, "not found")),
        }
    }

    // -------------------------------------------------------------------------------------- the tracker

    fn event(&self) -> Res<Resp> {
        let q = self.req;
        if len16(&String::from_utf8_lossy(&q.body)) > MAX_EVENT {
            return Ok(error(413, "too large"));
        }
        let test = |k: &str| self.app.test.then(|| q.header(k).map(String::from)).flatten();
        let ts = test("x-test-time").and_then(|t| t.parse().ok()).unwrap_or(self.now);
        let addr = self.client();
        let place = if self.app.test && q.header("x-test-country").is_some() { Default::default() } else { self.app.geo.place(addr) };
        let ip = test("x-test-ip").unwrap_or_else(|| addr.to_string());
        let facts = obj! {
            "body": String::from_utf8_lossy(&q.body).into_owned(), "ua": q.header("user-agent").unwrap_or(""), "ip": ip,
            "country": test("x-test-country").unwrap_or(place.0), "city": test("x-test-city").unwrap_or(place.1), "ts": ts,
            "sites": strs(&self.cfg.sites), "keep": strs(&self.cfg.url_params),
        };
        let bot = if self.app.test {
            // the tests name a network by its number
            let n = q.header("x-test-asn").unwrap_or("0");
            self.cfg.bot_networks != "off" && matches!(n, "16509" | "14618" | "396982" | "8075") || self.cfg.bot_networks == "strict" && matches!(n, "24940" | "9009" | "14061" | "16276")
        } else {
            bot_network(&self.cfg.bot_networks, addr)
        };
        let sig = q.header("signature-agent").unwrap_or("");
        let (ok, reason) = self.take(&facts, sig, bot, true)?;
        let mut r = obj! {"ok": ok}.with_opt("reason", reason);
        if self.app.test && ok {
            if let Some((a, via)) = traffic::classify(facts.s("ua"), &J::parse(&q.body).unwrap_or(J::Null), sig) {
                r = r.with("agent", a).with("class", "agent").with("via", via);
            }
        }
        Ok(json(202, &r))
    }
    /// Sorts one hit: an AI agent, a bot, or a person. (stored, why not)
    fn take(&self, facts: &J, signature: &str, bot: bool, wait: bool) -> Res<(bool, Option<String>)> {
        let body = J::parse(facts.s("body").as_bytes()).unwrap_or(J::Null);
        let (ua, ts) = (facts.s("ua"), facts.i("ts"));
        let store = |r: Res<bool>| match r {
            Ok(true) => Ok((true, None)),
            Ok(false) => Ok((false, Some("unavailable".to_string()))),
            Err(E::Bad(e)) => Ok((false, Some(e))),
            Err(e) => {
                eprintln!("a hit was not stored: {e}");
                Ok((false, Some("unavailable".to_string())))
            }
        };
        if let Some((agent, _)) = traffic::classify(ua, &body, signature) {
            let probe = facts.clone().with("ua", traffic::PARSE_UA).with("salt", ZERO_SALT);
            return match core::call(op::INGEST, &probe, &[]) {
                Ok((j, _)) => store(self.site(j.s("site"))?.agent(facts, &body, agent, ts)),
                Err(E::Bad(e)) => Ok((false, Some(e))),
                Err(e) => Err(e),
            };
        }
        // bots and unknown sites stop here; the salt only changes the visitor id, which is discarded
        let (host, why) = match core::call(op::INGEST, &facts.clone().with("salt", ZERO_SALT), &[]) {
            Ok((j, _)) => (j.s("site").to_string(), None),
            Err(E::Bad(e)) if e == "Bot" || e == "NoJs" => (body.s("d").to_string(), Some(e)),
            Err(E::Bad(e)) => return Ok((false, Some(e))),
            Err(e) => return Err(e),
        };
        let site = self.site(&host)?;
        let reason = match &why {
            Some(e) => Some(traffic::named(if e == "Bot" { "ua" } else { "nojs" }, ua)),
            None => bot.then(|| "asn".to_string()),
        };
        if let Some(r) = reason {
            if wait {
                site.drop_hit(ts, r); // the tests' bulk load does not count bots
            }
            return Ok((false, Some(why.unwrap_or("Bot".into()))));
        }
        store(site.ingest(facts, ts, wait))
    }

    // --------------------------------------------------------------------------------------- keys, notes

    fn tokens(&self) -> Res<Resp> {
        if self.who()?.is_none_or(|w| w.role != "owner") {
            return fail(401, "unauthorized", "Managing tokens needs the owner key.", "Send Authorization: Bearer <owner key> (`humble setup` printed it once; `humble key` makes a new one).");
        }
        let keys = &self.app.keys;
        match (&self.path[11..], &self.req.method[..]) {
            ("", "GET") => Ok(json(200, &obj! {"tokens": keys.list()?})),
            ("", "POST") => {
                let b = self.req.json().unwrap_or(J::Null);
                let scope = match b.has("scope") {
                    None => "read",
                    Some(s) => match parse_scope(s) {
                        Some(s) => s,
                        None => {
                            return Err(E::Fail(Box::new(Fail { status: 400, code: "bad_scope", message: format!("scope {s} is not a token scope."),
                                hint: "read (default) = the aggregates and MCP; annotate = also write private annotations; raw = also the raw event files (per-visit rows). Grants combine: \"annotate,raw\".".into(),
                                valid: Some(SCOPES.iter().map(|s| s.to_string()).collect()) })))
                        }
                    },
                };
                let name = b.get("name").and_then(J::str).map(str::trim).filter(|n| !n.is_empty()).unwrap_or("agent");
                Ok(json(201, &keys.create(name, scope, now_us() / 1000)?))
            }
            (id, "DELETE") if id.len() == 9 => {
                let id = &id[1..];
                if keys.revoke(id, now_us() / 1000)? {
                    return Ok(json(200, &obj! {"id": id, "revoked": true}));
                }
                fail(404, "not_found", format!("No live token {id}."), "GET /api/tokens lists them.")
            }
            _ => fail(405, "method_not_allowed", format!("{} {} is not a token route.", self.req.method, self.path), "GET/POST /api/tokens, DELETE /api/tokens/<id>."),
        }
    }

    fn annotations(&self, id: Option<i64>) -> Res<Resp> {
        let who = self.who()?;
        let read = self.req.method == "GET" && id.is_none();
        if who.is_none() && !(read && self.cfg.public) {
            return fail(401, "unauthorized", "Annotations need a key.", "Send Authorization: Bearer <owner key, or a token>.");
        }
        if !read && !who.as_ref().is_some_and(|w| can(&w.role, "annotate")) {
            // `error` is "forbidden" here, unlike the code
            let f = Fail { status: 403, code: "read_only", message: "This key can read but not annotate.".into(), valid: None, hint: "Use the owner key, or a token with the annotate scope: `humble token create --scope annotate --name <agent>` (or POST /api/tokens {\"scope\": \"annotate\"}).".into() };
            let J::Obj(mut o) = f.json() else { unreachable!() };
            o.insert(0, ("error".into(), "forbidden".into()));
            return Ok(json(403, &J::Obj(o)));
        }
        let b = if matches!(&self.req.method[..], "POST" | "PATCH") {
            self.req.json().or_else(|_| core::bad_arg("The body is not JSON.", "Send a JSON object.", &[]))?
        } else {
            J::Null
        };
        let site = self.site_of()?;
        let (host, today, now_ms) = (site.host.clone(), local_date(self.now, &self.cfg.tz), now_us() / 1000);
        let w = who.as_ref().map(|w| notes::Writer::of(w, false));
        let mut n = site.notes.lock().unwrap();
        if read {
            let p = |k: &str| self.req.param(k).map(J::from);
            let (from, to) = notes::parse_range(p("from").as_ref(), p("to").as_ref())?;
            let l = n.list(&from, &to, who.is_some());
            return Ok(json(200, &obj! {"site": host, "tz": &self.cfg.tz, "from": from, "to": to, "annotations": l}));
        }
        let w = w.unwrap();
        match (&self.req.method[..], id) {
            ("POST", None) => {
                let (x, dup) = n.create(notes::parse(&b, &today, false)?, &w, now_ms)?;
                let r = obj! {"site": host, "annotation": x};
                Ok(if dup { json(200, &r.with("duplicate", true)) } else { json(201, &r) })
            }
            ("PATCH", Some(id)) if id > 0 => Ok(json(200, &obj! {"site": host, "annotation": n.update(id, notes::parse(&b, &today, true)?, &w, now_ms)?})),
            ("DELETE", Some(id)) if id > 0 => {
                n.remove(id, &w)?;
                Ok(json(200, &obj! {"site": host, "id": id, "deleted": true}))
            }
            _ => fail(405, "method_not_allowed", format!("{} {} is not an annotations route.", self.req.method, self.path), "GET/POST /api/v1/annotations, PATCH/DELETE /api/v1/annotations/<id>."),
        }
    }

    // ------------------------------------------------------------------------------------- files, queries

    fn raw_day(&self, site: &Site, day: &str, format: &'static str) -> Res<Resp> {
        let tz = &self.cfg.tz;
        let today = local_date(self.now, tz);
        let refuse = |e: &str, m: String, hint: &str| Ok(json(400, &obj! {"error": e, "message": m, "hint": hint}));
        if !is_date(day) {
            return refuse("bad_day", format!("{day} is not a date."), "A local date YYYY-MM-DD in the site's time zone.");
        }
        if *day > today[..] {
            return refuse("future_day", format!("{day} is after today ({today} in {tz})."), "Ask for today or earlier days; a day before the first event is an empty file.");
        }
        let (from, to) = (local_midnight(day, tz), local_midnight(&add_days(day, 1), tz));
        let snap = site.snapshot(from.div_euclid(DAY_US), (to - 1).div_euclid(DAY_US));
        let segs: Vec<&str> = snap.rows.iter().flat_map(|r| &r.segs).map(|g| &g.k[..]).collect();
        let key = format!("{}/{day}.{format}/{tz}/{}/{}", site.host, segs.join(","), snap.tail.last().map_or(0, |e| e.id));
        let hit = self.app.raw.lock().unwrap().iter().find(|x| x.0 == key).map(|x| x.1.clone());
        let f = match hit {
            Some(f) => f,
            None => {
                let f = Arc::new(raw::file(site, day, format, tz)?);
                let mut c = self.app.raw.lock().unwrap();
                c.push((key, f.clone()));
                while c.len() > 1 && c.iter().map(|x| x.1 .0.len()).sum::<usize>() > RAW_CACHE {
                    c.remove(0);
                }
                f
            }
        };
        let (bytes, n) = &*f;
        let kind = raw::FORMATS.iter().find(|x| x.0 == format).unwrap().1;
        let head = |r: Resp| r.with("content-type", kind).with("content-disposition", disposition(&format!("{}-{day}.{format}", site.host))).with("accept-ranges", "bytes").with("x-events", n.to_string())
            .with("cache-control", if *day < today[..] { "private, max-age=3600" } else { "private, no-store" });
        let size = bytes.len();
        let Some(r) = self.req.header("range").filter(|_| self.req.method == "GET") else { return Ok(head(Resp::new(200, bytes.clone()))) };
        Ok(match range(r, size) {
            Some((a, b)) => head(Resp::new(206, bytes[a..=b].to_vec())).with("content-range", format!("bytes {a}-{b}/{size}")),
            None => head(Resp::new(416, vec![])).with("content-range", format!("bytes */{size}")),
        })
    }

    /// POST /api/query: raw core queries, for the owner
    fn query(&self) -> Res<Resp> {
        let b = self.req.json().unwrap_or(J::Null);
        let bad = |s: &str| Err(E::Bad(s.into()));
        if !b.is_obj() && b.arr().is_none() {
            return bad("body: {queries}");
        }
        let none = J::Arr(vec![]);
        let Some(qs) = b.has("queries").unwrap_or(&none).arr().filter(|q| q.len() <= 64 && q.iter().all(J::is_obj)) else { return bad("queries: 0-64 query objects") };
        let truthy = |k: &str| b.get(k).is_some_and(|v| !matches!(v, J::Null | J::Bool(false)));
        if qs.is_empty() && !truthy("rt") && !truthy("meta") {
            return bad("queries: 1-64 query objects");
        }
        let have: Option<Vec<Option<String>>> = match b.get("have") {
            None => None,
            Some(h) => match h.arr().filter(|h| h.len() == qs.len() && h.iter().all(|x| *x == J::Null || x.str().is_some_and(|s| s.len() <= 64))) {
                Some(h) => Some(h.iter().map(|x| x.str().map(String::from)).collect()),
                None => return bad("have: one etag (or null) per query"),
            },
        };
        for q in qs {
            self.site(q.s("site"))?;
            if q.get("from").and_then(J::num).is_none() || q.get("to").and_then(J::num).is_none() {
                return bad("MissingField"); // the core's word for it
            }
            if q.get("tz").is_some_and(|t| *t != J::Null && !t.str().is_some_and(|t| t.is_empty() || valid_tz(t))) {
                let t = q.get("tz").unwrap();
                return bad(&format!("bad tz {}", t.str().map_or_else(|| t.to_string(), String::from)));
            }
        }
        if b.get("site").is_some_and(|s| s.str().is_none()) {
            return bad("site: a string");
        }
        let own = b.get("site").and_then(J::str).or(qs.first().map(|q| q.s("site"))).unwrap_or("").to_string();
        self.site(&own)?;
        let mut out = vec![J::Null; qs.len()];
        let (mut rt, mut meta) = (None, None);
        let mut hosts: Vec<&str> = qs.iter().map(|q| q.s("site")).chain([&own[..]]).collect();
        hosts.sort();
        hosts.dedup();
        for h in hosts {
            let ix: Vec<usize> = (0..qs.len()).filter(|i| qs[*i].s("site") == h).collect();
            let sub: Vec<J> = ix.iter().map(|i| qs[*i].clone()).collect();
            let hv: Option<Vec<Option<String>>> = have.as_ref().map(|v| ix.iter().map(|i| v[*i].clone()).collect());
            let now = b.get("rt").and_then(|r| r.get("now")).and_then(J::num).filter(|_| self.app.test).map_or(self.now, |n| n as i64);
            let a = Ask { have: hv.as_deref(), rt: (h == own && truthy("rt")).then_some(now), meta: h == own && truthy("meta"), opts: Opts { rollups: b.get("use_rollups") != Some(&J::Bool(false)), ..Opts::default() }, ..Ask::default() };
            let r = serve(&*self.site(h)?, &sub, a)?;
            for ((i, e), rows) in ix.iter().zip(r.etags).zip(r.rows) {
                let x = obj! {}.with_opt("id", qs[*i].get("id")).with("etag", e);
                out[*i] = match rows {
                    Some(r) => x.with("rows", r),
                    None => x.with("same", true),
                };
            }
            rt = rt.or(r.rt);
            meta = meta.or(r.meta);
        }
        Ok(json(200, &obj! {"results": out}.with_opt("rt", rt).with_opt("meta", meta)))
    }

    // --------------------------------------------------------------------------------------------- tests

    fn test(&self, site: &Site) -> Res<Resp> {
        let ok = Ok(json(200, &obj! {"ok": true}));
        match &self.path[10..] {
            "bulk" => {
                let b = self.body()?;
                let mut n = 0;
                for it in b.arr().unwrap_or(&[]) {
                    let facts = it.clone().with("sites", strs(&self.cfg.sites)).with("keep", strs(&self.cfg.url_params));
                    n += self.take(&facts, it.s("sig"), false, false)?.0 as i64;
                }
                for h in &self.cfg.sites {
                    self.site(h)?.settle();
                }
                Ok(json(200, &obj! {"ok": true, "n": n}))
            }
            "pause" => {
                site.paused.store(self.req.param("on").as_deref() == Some("1"), Ordering::Relaxed);
                ok
            }
            "fxclear" => {
                *site.blocks.lock().unwrap() = Default::default();
                ok
            }
            "stats" => Ok(json(200, &site.stats())),
            "advance" | "drop" => {
                site.settle();
                ok
            }
            _ => Ok(error(404, "not found")),
        }
    }
}

/// "<site>/<day>.<format>"
fn raw_path(p: &str) -> Option<(String, &str, &'static str)> {
    let (site, f) = p.split_once('/')?;
    let day = f.get(..10).filter(|d| d.bytes().enumerate().all(|(i, c)| if i == 4 || i == 7 { c == b'-' } else { c.is_ascii_digit() }))?;
    let format = raw::FORMATS.iter().find(|x| f[10..].strip_prefix('.') == Some(x.0))?.0;
    Some((unuri(site, false).unwrap_or_default(), day, format))
}
fn disposition(name: &str) -> String {
    let n: String = name.chars().map(|c| if c.is_ascii_alphanumeric() || "_.-".contains(c) { c } else { '_' }).collect();
    format!("attachment; filename=\"{n}\"")
}
/// "bytes=a-b" -> the first and last byte
fn range(h: &str, size: usize) -> Option<(usize, usize)> {
    let (a, b) = h.strip_prefix("bytes=")?.split_once('-')?;
    let num = |s: &str| (s.len() <= 15 && s.bytes().all(|c| c.is_ascii_digit())).then(|| s.parse::<usize>().ok()).flatten();
    let (a, b) = (num(a)?, if b.is_empty() { size.checked_sub(1)? } else { num(b)?.min(size.checked_sub(1)?) });
    (a <= b).then_some((a, b))
}

// --------------------------------------------------------------------------------------- the dashboard API

fn titled(s: &Side, dim: &str, rows: &mut [v1::Row]) {
    if ["path", "entry_page", "exit_page"].contains(&dim) {
        rows.iter_mut().for_each(|r| r.title = s.title(&r.key).cloned());
    }
}
fn rows(r: &serve_rows::Rows) -> Vec<Vec<v1::Row>> {
    r.iter().map(|x| x.as_ref().map_or(vec![], |v| v1::rows_of(&J::Arr(v.clone())))).collect()
}
mod serve_rows {
    pub type Rows = Vec<Option<Vec<crate::js::J>>>;
}
fn extra(site: &Site, p: &v1::Plan, mediums: &[v1::Row]) -> Res<Option<Vec<v1::Row>>> {
    let Some(q) = p.second(mediums) else { return Ok(None) };
    Ok(Some(rows(&serve(site, &[q], Ask::default())?.rows).remove(0)))
}
/// the site's first local date with data, only asked for by the period "all"
fn first_day(site: &Site, q: &v1::Q, tz: &str) -> Option<String> {
    (q.period == "all").then(|| site.oldest()).flatten().map(|t| local_date(t, tz))
}
fn realtime_of(site: &Site, rt: &J) -> J {
    let mut pages = v1::rows_of(rt.get("pages").unwrap_or(&J::Null));
    site.side(|s| titled(s, "path", &mut pages));
    let v = rt.get("totals").map_or(0, |t| t.i("visitors"));
    obj! {"visitors": v, "pages": pages.iter().map(v1::Row::json).collect::<Vec<_>>()}
}
pub fn realtime(site: &Site, now: i64) -> Res<J> {
    let r = serve(site, &[], Ask { rt: Some(now), ..Ask::default() })?;
    Ok(realtime_of(site, &r.rt.unwrap_or(J::Null)))
}

pub fn overview(site: &Site, x: &v1::OvReq, tz: &str, now: i64, all_notes: bool) -> Res<J> {
    site.settle();
    let first = first_day(site, &x.q, tz);
    let p = v1::plan_overview(&site.host, tz, now, &x.q, first.as_deref());
    // a new title or note alone changes the etag too; "p": the public notes only
    let tv = site.side(|s| s.titles_ver);
    let nv = site.notes.lock().unwrap().ver;
    let mut suffix = String::new();
    if tv > 0 {
        suffix += &format!(".t{tv}");
    }
    if nv > 0 {
        suffix += &format!(".n{nv}{}", if all_notes { "" } else { "p" });
    }
    let have = x.have.as_deref().and_then(|h| h.strip_suffix(&suffix[..]));
    let r = serve(site, &p.queries, Ask { rt: x.rt.then_some(now), combined: Some((&v1::combined_etag, have)), ..Ask::default() })?;
    let etag = r.etag.unwrap_or_default();
    let today = local_midnight(&local_date(now, tz), tz);
    let (dropped, agents) = site.side(|s| {
        let d = obj! {"today": dropped(s, today, now + 1), "period": dropped(s, p.r.from_us, p.r.to_us.min(now + 1))};
        (d, x.q.agent_path().map(|path| agents_block(s, &p.r, now, path)))
    });
    let mut config = v1::config(&site.host, tz, now);
    if !site.has_data() {
        config.set("no_data_yet", true);
    }
    let head = obj! {"etag": format!("{etag}{suffix}"), "config": config}.with_opt("realtime", r.rt.map(|t| realtime_of(site, &t))).with("dropped", dropped).with("agents", agents);
    if have == Some(&etag[..]) {
        return Ok(head.with("same", true));
    }
    let rs = rows(&r.rows);
    let ex = extra(site, &p, &rs[v1::MEDIUM_AT])?;
    let mut o = v1::overview(&p, &rs, ex);
    site.side(|s| o.lists.iter_mut().for_each(|(d, l)| titled(s, d, &mut l.rows)));
    let l = site.notes.lock().unwrap().list(&p.r.from, &p.r.to, all_notes);
    Ok(o.json(head).with("annotations", l))
}

pub fn list(site: &Site, x: &v1::ListReq, tz: &str, now: i64) -> Res<J> {
    let first = first_day(site, &x.q, tz);
    if v1::AGENT_DIMS.contains(&&x.dim[..]) {
        let r = v1::ranges(&x.q, tz, now, first.as_deref());
        return Ok(site.side(|s| agent_list(s, x, &r, now)));
    }
    let p = v1::plan_list(&site.host, tz, now, x, first.as_deref());
    let rs = rows(&serve(site, &p.queries, Ask::default())?.rows);
    let ex = if x.dim == "channel" { extra(site, &p, &rs[2])? } else { None };
    let mut page = v1::list(x, &rs, ex);
    site.side(|s| titled(s, &x.dim, &mut page.rows));
    Ok(page.json().with("range", p.r.json()))
}

/// bot hits by reason, a named one ("ua/gptbot") also under its base, and the total
fn dropped(s: &Side, from: i64, to: i64) -> J {
    let mut m: BTreeMap<&str, i64> = BTreeMap::from([("total", 0)]);
    for (r, n) in s.dropped(from.div_euclid(SLOT_US), (to + SLOT_US - 1).div_euclid(SLOT_US)) {
        if let Some((base, _)) = r.split_once('/') {
            *m.entry(base).or_default() += n;
        }
        *m.entry(r).or_default() += n;
        *m.entry("total").or_default() += n;
    }
    J::Obj(m.into_iter().map(|(k, n)| (k.to_string(), n.into())).collect())
}

struct Agent<'a> {
    id: &'a str,
    name: String,
    hits: i64,
    events: i64,
    visitors: Option<i64>,
}
fn agent_rows<'a>(s: &'a Side, a: i64, b: i64, path: Option<&str>) -> Vec<Agent<'a>> {
    let v = s.agent_visitors(a, b);
    let mut l: Vec<Agent> = s.agent_hits(a, b, path).into_iter().map(|(id, hits, events)| Agent { id, name: traffic::label(id), hits, events, visitors: path.is_none().then(|| v.get(id).copied().unwrap_or(0)) }).collect();
    l.sort_by(|x, y| y.hits.cmp(&x.hits).then(y.events.cmp(&x.events)).then(x.id.cmp(y.id)));
    l
}
fn agent_json(x: &Agent) -> J {
    obj! {"key": x.id, "name": &x.name, "hits": x.hits, "events": x.events, "visitors": x.visitors}
}
/// pages (kind 0) or events (1), most hits first: (json, texts to search in)
fn agent_pages(s: &Side, a: i64, b: i64, kind: u8, agent: Option<&str>, path: Option<&str>) -> Vec<(J, Vec<String>)> {
    let mut l = s.agent_keys(a, b, kind, agent, path);
    l.sort_by(|x, y| y.1.cmp(&x.1).then_with(|| cmp16(x.0, y.0)));
    l.into_iter().map(|(key, hits, agents)| {
        let t = (kind == 0).then(|| s.title(key)).flatten();
        (obj! {"key": key, "hits": hits, "agents": agents}.with_opt("title", t), [key].into_iter().map(String::from).chain(t.cloned()).collect())
    }).collect()
}
fn slots(from: i64, to: i64) -> (i64, i64) {
    (from.div_euclid(SLOT_US), to.div_euclid(SLOT_US))
}
fn agents_block(s: &Side, r: &v1::Ranges, now: i64, path: Option<&str>) -> J {
    let (a, b) = slots(r.from_us, r.to_us.min(now + SLOT_US));
    let (pa, pb) = slots(r.prev_from_us, r.prev_clip_us);
    let (cur, prev) = (agent_rows(s, a, b, path), agent_rows(s, pa, pb, path));
    let sum = |v: &[Agent]| obj! {"hits": v.iter().map(|x| x.hits).sum::<i64>(), "events": v.iter().map(|x| x.events).sum::<i64>(), "visitors": path.is_none().then(|| v.iter().filter_map(|x| x.visitors).sum::<i64>())};
    let pages = agent_pages(s, a, b, 0, None, path);
    sum(&cur).with("prev", sum(&prev)).with("top", cur.iter().take(5).map(agent_json).collect::<Vec<_>>()).with("agents_total", cur.len())
        .with("pages", pages.iter().take(5).map(|x| x.0.clone()).collect::<Vec<_>>()).with("pages_total", pages.len()).with_opt("path", path)
}
fn agent_list(s: &Side, x: &v1::ListReq, r: &v1::Ranges, now: i64) -> J {
    let (a, b) = slots(r.from_us, r.to_us.min(now + SLOT_US));
    let path = x.q.agent_path().flatten();
    let agent = x.agent.as_deref();
    let mut l: Vec<(J, Vec<String>)> = match &x.dim[..] {
        "agent" => agent_rows(s, a, b, path).iter().filter(|r| agent.is_none_or(|g| g == r.id)).map(|r| (agent_json(r), vec![r.id.to_string(), r.name.clone()])).collect(),
        "agent_event" => agent_pages(s, a, b, 1, agent, None),
        _ => agent_pages(s, a, b, 0, agent, path),
    };
    let q = x.search.to_lowercase();
    l.retain(|r| q.is_empty() || r.1.iter().any(|t| t.to_lowercase().contains(&q)));
    obj! {"rows": l.iter().take(x.limit).map(|r| r.0.clone()).collect::<Vec<_>>(), "total": l.len(), "range": r.json()}
}

/// the dashboard's address for one site
pub fn dashboard(c: &Ctx, site: &str) -> String {
    let o = c.origin();
    if c.hostname() == site { format!("{o}/_a/") } else { format!("{o}/_a/?site={}", uri(site)) }
}
