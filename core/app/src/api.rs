//! The API's routes: the paths, checks and answers of src/adapters/cloudflare/do.ts, agent.ts and notes.ts.
use crate::core::{self, fail, op, Fail, Res, E};
use crate::env::Env;
use crate::http::{Req, Resp};
use crate::js::{cmp16, len16, strs, trim, unuri, uri, J};
use crate::keys::{can, parse_scope, Keys, Who, SCOPES};
use crate::serve::{days, serve, Ask, Opts};
use crate::side::{Side, Titled, SLOT_US};
use crate::site::{drop_rec, Data, Site, View, Want};
use crate::store::{Io, Job, NewRec};
use crate::time::{is_date, local_date, local_midnight, valid_tz, DAY_US};
use crate::notes::{self, Edit};
use crate::{mcp, obj, raw, traffic, v1};
use hbcore::ingest::Facts;
use std::cell::OnceCell;
use std::collections::BTreeMap;
use std::sync::Arc;

const PUBLIC_PATHS: [&str; 5] = ["/api/v1/config", "/api/v1/sites", "/api/v1/overview", "/api/v1/list", "/api/v1/realtime"];
const ZERO_SALT: &[u8] = b"00000000000000000000000000000000";
const MAX_EVENT: usize = 16_384;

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

/// one request
pub struct Ctx<'a> {
    pub env: &'a Env<'a>,
    pub req: &'a Req,
    pub io: Io,
    path: &'a str,
    pub now: i64,
    who: OnceCell<Option<Who>>,
}

/// Answers a request whose path (after /_a) starts with /api/.
pub fn handle<'a>(env: &'a Env<'a>, req: &'a Req) -> Job<'a, Resp> {
    Job::new(move |io| async move {
        let mut c = Ctx { env, req, io, path: req.route(), now: env.now, who: OnceCell::new() };
        if env.test && c.path != "/api/event" {
            if let Some(n) = req.param("now").and_then(|n| n.parse::<f64>().ok()).filter(|n| n.is_finite()) {
                c.now = n as i64;
            }
        }
        let r = if req.method == "OPTIONS" { Ok(Resp::new(204, vec![])) } else { c.api().await };
        let r = r.unwrap_or_else(|e| match e {
            E::Bad(m) => error(400, &m),
            E::Internal(m) => {
                (env.log)(&format!("{} {}: {m}", req.method, c.path));
                error(500, &format!("internal error (see {})", env.words.log))
            }
            E::Fail(f) => {
                let J::Obj(mut o) = f.json() else { unreachable!() };
                o.insert(0, ("error".into(), f.code.into()));
                json(f.status, &J::Obj(o))
            }
        });
        let r = if r.has("cache-control") || c.path == "/api/event" { r } else { r.with("cache-control", if PUBLIC_PATHS.contains(&c.path) || c.path == "/api/health" { "no-store" } else { "private, no-store" }) };
        cors(r, "GET, POST, PATCH, DELETE, OPTIONS").with("x-robots-tag", "noindex")
    })
}

fn bytes(v: &[String]) -> Vec<&[u8]> {
    v.iter().map(|s| s.as_bytes()).collect()
}
fn bearer(req: &Req) -> Option<&str> {
    req.header("authorization").and_then(|h| h.strip_prefix("Bearer "))
}

/// where the log records of one hit go, or why it does not count
struct Sorted {
    to: Option<(String, Vec<NewRec>)>,
    /// None: a view or an agent's hit
    refused: Option<String>,
}
impl Sorted {
    fn no(why: impl Into<String>) -> Sorted {
        Sorted { to: None, refused: Some(why.into()) }
    }
}

impl Ctx<'_> {
    fn body(&self) -> Res<J> {
        self.req.json().map_err(|e| E::Bad(format!("the body is not JSON ({e})")))
    }
    fn keys(&self) -> Keys<'_> {
        Keys { env: self.env, io: &self.io }
    }
    /// whose key the request carries
    pub async fn who(&self) -> Res<Option<Who>> {
        if let Some(w) = self.who.get() {
            return Ok(w.clone());
        }
        let k = bearer(self.req).map(|k| trim(k).to_string()).or_else(|| self.req.param("key")).or_else(|| self.req.param("token")).unwrap_or_default();
        let w = if self.env.cfg.owner(&k) { Some(Who { role: "owner".into(), name: "owner".into(), id: None }) } else { self.keys().check(&k).await? };
        Ok(self.who.get_or_init(|| w).clone())
    }
    pub fn hostname(&self) -> String {
        let h = self.req.header("host").unwrap_or("").to_ascii_lowercase();
        match h.rsplit_once(':') {
            Some((a, p)) if p.bytes().all(|c| c.is_ascii_digit()) => a.into(),
            _ => h,
        }
    }
    pub fn site(&self, host: &str) -> Res<Site<'_>> {
        if !self.env.cfg.sites.iter().any(|s| s == host) {
            return Err(E::Bad(if host.is_empty() { "site required" } else { "unknown site" }.into()));
        }
        Ok(Site { host: host.into(), env: self.env, io: &self.io })
    }
    /// the site a request is about: named in it, else the page's own host, else the first
    fn site_of(&self) -> Res<Site<'_>> {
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
        self.site(if self.env.cfg.sites.contains(&h) { &h } else { &self.env.cfg.sites[0] })
    }

    async fn api(&self) -> Res<Resp> {
        let (path, method, cfg) = (self.path, &self.req.method[..], self.env.cfg);
        match (path, method) {
            ("/api/event", "POST") => return self.event().await,
            ("/api/health", _) => return Ok(json(200, &obj! {"ok": true, "core": core::call(op::INFO, &obj! {}, &[])?.0, "testMode": self.env.test})),
            ("/api/mcp", _) => return Ok(mcp::handle(self).await),
            ("/api/auth", "GET") => {
                let Some(w) = self.who().await? else { return fail(401, "unauthorized", "No valid key.", "Send Authorization: Bearer <owner key or read token>.") };
                return Ok(json(200, &obj! {"role": w.role, "sites": strs(&cfg.sites), "tz": &cfg.tz}));
            }
            _ => {}
        }
        if path == "/api/tokens" || path.starts_with("/api/tokens/") {
            return self.tokens().await;
        }
        if let Some(rest) = path.strip_prefix("/api/v1/annotations") {
            let id = rest.strip_prefix('/').filter(|i| (1..=12).contains(&i.len()) && i.bytes().all(|c| c.is_ascii_digit())).and_then(|i| i.parse::<i64>().ok());
            if rest.is_empty() || id.is_some() {
                return self.annotations(id).await;
            }
        }
        // the access rule: a public dashboard shows totals; everything else needs the owner's key, or a token with the right
        let raw = path.strip_prefix("/api/v1/raw/").and_then(raw_path);
        // (a key with a second space before it opens only the routes that go through `who`, as in the Worker)
        let owner = cfg.owner(&bearer(self.req).map(String::from).or_else(|| self.req.param("token")).unwrap_or_default());
        let open = cfg.public && PUBLIC_PATHS.contains(&path);
        if !owner && !open {
            let role = self.who().await?.map(|w| w.role).filter(|r| r != "owner");
            if !role.is_some_and(|r| PUBLIC_PATHS.contains(&path) || (raw.is_some() && can(&r, "raw"))) {
                return Ok(error(401, "unauthorized"));
            }
        }
        if let Some((host, day, format)) = raw.filter(|_| method == "GET" || method == "HEAD") {
            return self.raw_day(&self.site(&host)?, day, format).await;
        }
        let site = &self.site_of()?;
        let q = |k: &str| self.req.param(k);
        match (path, method) {
            ("/api/compact", "POST") => {
                let steps = q("steps").and_then(|s| s.parse::<i64>().ok()).unwrap_or(1).clamp(1, 10_000);
                let (mut last, mut runs, mut more) = (("idle", 0), 0, true);
                let force = q("force").as_deref() == Some("1");
                while runs < steps && more {
                    match site.tick(self.now, force).await? {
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
            ("/api/v1/config", "GET") => Ok(json(200, &v1::config(&site.host, &cfg.tz, self.now).with("sites", strs(&cfg.sites)))),
            ("/api/v1/sites", "GET") => {
                let l: Vec<J> = cfg.sites.iter().enumerate().map(|(i, h)| obj! {"host": h, "default": i == 0}).collect();
                Ok(json(200, &obj! {"sites": l, "tz": &cfg.tz}))
            }
            ("/api/v1/overview", "POST") => {
                let b = self.body()?;
                let r = v1::parse_overview(&b).map_err(E::Bad)?;
                let now = v1::read_now(b.get("now"), self.env.test).map_err(E::Bad)?.unwrap_or(self.now);
                let role = self.who().await?.map(|w| w.role);
                let mut x = overview(site, &site.view().await?, &r, &cfg.tz, now, role.is_some()).await?;
                if let Some(J::Obj(o)) = x.get("config") {
                    let mut c = J::Obj(o.clone()).with("sites", strs(&cfg.sites));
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
                let now = v1::read_now(b.get("now"), self.env.test).map_err(E::Bad)?.unwrap_or(self.now);
                Ok(json(200, &list(site, &site.view().await?, &r, &cfg.tz, now).await?))
            }
            ("/api/v1/realtime", "GET") => Ok(json(200, &realtime(site, &site.view().await?, self.now).await?)),
            ("/api/v1/export", "GET") => {
                let day = q("day").filter(|d| is_date(d)).ok_or_else(|| E::Bad("day: a local date YYYY-MM-DD in the site's time zone".into()))?;
                let (s, n) = raw::export(site, &site.view().await?, &day, &cfg.tz).await?;
                Ok(Resp::new(200, s.into_bytes()).with("content-type", "application/x-ndjson; charset=utf-8").with("content-disposition", disposition(&format!("{}-{day}.ndjson", site.host))).with("x-events", n.to_string()).with("cache-control", "no-store"))
            }
            ("/api/query", "POST") => self.query().await,
            ("/api/realtime", _) => {
                let r = serve(site, &site.view().await?, &[], Ask { rt: Some(self.now), ..Ask::default() }).await?;
                Ok(json(200, &r.rt.unwrap_or(J::Null)))
            }
            _ if self.env.test && path.starts_with("/api/test/") => self.test(site).await,
            _ => Ok(error(404, "not found")),
        }
    }

    // -------------------------------------------------------------------------------------- the tracker

    async fn event(&self) -> Res<Resp> {
        let q = self.req;
        let body = String::from_utf8_lossy(q.body.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&q.body)).into_owned();
        if len16(&body) > MAX_EVENT {
            return Ok(error(413, "too large"));
        }
        let ts = q.header("x-test-time").filter(|_| self.env.test).and_then(|t| t.parse().ok()).unwrap_or(self.now);
        let who = &q.client;
        let ua = q.header("user-agent").unwrap_or("");
        let facts = Facts {
            body: body.as_bytes(), ua: ua.as_bytes(), ip: who.ip.as_bytes(), country: who.country.as_bytes(), city: who.city.as_bytes(), ts, salt: ZERO_SALT,
            sites: Some(bytes(&self.env.cfg.sites)), keep: bytes(&self.env.cfg.url_params),
        };
        let sig = q.header("signature-agent").unwrap_or("");
        let mut s = self.sort(&facts, ua, sig, who.bot_network).await?;
        if let Some((host, recs)) = s.to {
            // a bot's count may wait for the next write, a person's or an agent's hit not
            if !self.site(&host)?.append(recs, s.refused.is_none()).await && s.refused.is_none() {
                s.refused = Some("unavailable".into());
            }
        }
        let mut r = obj! {"ok": s.refused.is_none()}.with_opt("reason", s.refused.clone());
        if self.env.test && s.refused.is_none() {
            if let Some((a, via)) = traffic::classify(ua, &J::parse(&q.body).unwrap_or(J::Null), sig) {
                r = r.with("agent", a).with("class", "agent").with("via", via);
            }
        }
        Ok(json(202, &r))
    }
    /// Sorts one hit: an AI agent, a bot, or a person.
    async fn sort(&self, facts: &Facts<'_>, ua: &str, signature: &str, bot: bool) -> Res<Sorted> {
        let body = J::parse(facts.body).unwrap_or(J::Null);
        let store = |host: String, r: Res<Vec<NewRec>>| match r {
            Ok(v) => Ok(Sorted { to: Some((host, v)), refused: None }),
            Err(E::Bad(e)) => Ok(Sorted::no(e)),
            Err(e) => {
                (self.env.log)(&format!("a hit was not stored: {e}"));
                Ok(Sorted::no("unavailable"))
            }
        };
        if let Some((agent, _)) = traffic::classify(ua, &body, signature) {
            let probe = Facts { ua: traffic::PARSE_UA.as_bytes(), sites: facts.sites.clone(), keep: facts.keep.clone(), ..*facts };
            return match core::ingest(&probe) {
                Ok((b, _)) => {
                    let host = String::from_utf8_lossy(&b.site).into_owned();
                    let recs = self.site(&host)?.agent(facts, &body, agent).await;
                    store(host, recs)
                }
                Err(E::Bad(e)) => Ok(Sorted::no(e)),
                Err(e) => Err(e),
            };
        }
        // bots and unknown sites stop here; the salt only changes the visitor id, which is discarded
        let (host, built, why) = match core::ingest(facts) {
            Ok(b) => (String::from_utf8_lossy(&b.0.site).into_owned(), Some(b), None),
            Err(E::Bad(e)) if e == "Bot" || e == "NoJs" => (body.s("d").to_string(), None, Some(e)),
            Err(E::Bad(e)) => return Ok(Sorted::no(e)),
            Err(e) => return Err(e),
        };
        let site = self.site(&host)?;
        let reason = match &why {
            Some(e) => Some(traffic::named(if e == "Bot" { "ua" } else { "nojs" }, ua)),
            None => bot.then(|| "asn".to_string()),
        };
        match (reason, built) {
            (None, Some((b, rec))) => store(host, site.event(facts, b, &rec).await),
            (r, _) => Ok(Sorted { to: Some((host, vec![drop_rec(facts.ts, &r.unwrap_or_default())])), refused: Some(why.unwrap_or("Bot".into())) }),
        }
    }

    // --------------------------------------------------------------------------------------- keys, notes

    async fn tokens(&self) -> Res<Resp> {
        if self.who().await?.is_none_or(|w| w.role != "owner") {
            return fail(401, "unauthorized", "Managing tokens needs the owner key.", format!("Send Authorization: Bearer <owner key> ({}).", self.env.words.owner_key));
        }
        let keys = self.keys();
        match (&self.path[11..], &self.req.method[..]) {
            ("", "GET") => Ok(json(200, &obj! {"tokens": keys.list().await?})),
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
                let name = b.get("name").and_then(J::str).map(trim).filter(|n| !n.is_empty()).unwrap_or("agent");
                Ok(json(201, &keys.create(name, scope).await?))
            }
            (id, "DELETE") if id.len() == 9 && id[1..].bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit()) => {
                let id = &id[1..];
                if keys.revoke(id).await? {
                    return Ok(json(200, &obj! {"id": id, "revoked": true}));
                }
                fail(404, "not_found", format!("No live token {id}."), "GET /api/tokens lists them.")
            }
            _ => fail(405, "method_not_allowed", format!("{} {} is not a token route.", self.req.method, self.path), "GET/POST /api/tokens, DELETE /api/tokens/<id>."),
        }
    }

    async fn annotations(&self, id: Option<i64>) -> Res<Resp> {
        let who = self.who().await?;
        let read = self.req.method == "GET" && id.is_none();
        if who.is_none() && !(read && self.env.cfg.public) {
            return fail(401, "unauthorized", "Annotations need a key.", "Send Authorization: Bearer <owner key, or a token>.");
        }
        if !read && !who.as_ref().is_some_and(|w| can(&w.role, "annotate")) {
            // `error` is "forbidden" here, unlike the code
            let f = Fail { status: 403, code: "read_only", message: "This key can read but not annotate.".into(), valid: None, hint: format!("Use the owner key, or a token with the annotate scope: `{} create --scope annotate --name <agent>` (or POST /api/tokens {{\"scope\": \"annotate\"}}).", self.env.words.token) };
            let J::Obj(mut o) = f.json() else { unreachable!() };
            o.insert(0, ("error".into(), "forbidden".into()));
            return Ok(json(403, &J::Obj(o)));
        }
        let b = if matches!(&self.req.method[..], "POST" | "PATCH") {
            self.req.json().or_else(|_| core::bad_arg("The body is not JSON.", "Send a JSON object.", &[]))?
        } else {
            J::Null
        };
        // unlike elsewhere, the site in the body goes before the one in the address
        let site = &match b.get("site").and_then(J::str) {
            Some(s) => self.site(s)?,
            None => self.site_of()?,
        };
        let (host, today) = (&site.host, local_date(self.now, &self.env.cfg.tz));
        let w = who.as_ref().map(|w| notes::Writer::of(w, false));
        if read {
            let p = |k: &str| self.req.param(k).map(J::from);
            let (from, to) = notes::parse_range(p("from").as_ref(), p("to").as_ref())?;
            let l = notes::load(site).await?.list(&from, &to, who.is_some());
            return Ok(json(200, &obj! {"site": host, "tz": &self.env.cfg.tz, "from": from, "to": to, "annotations": l}));
        }
        let w = w.unwrap();
        match (&self.req.method[..], id) {
            ("POST", None) => {
                let (x, new) = notes::edit(site, Edit::Create(notes::parse(&b, &today, false)?), &w).await?;
                let r = obj! {"site": host, "annotation": x};
                Ok(if new { json(201, &r) } else { json(200, &r.with("duplicate", true)) })
            }
            ("PATCH", Some(id)) if id > 0 => Ok(json(200, &obj! {"site": host, "annotation": notes::edit(site, Edit::Update(id, notes::parse(&b, &today, true)?), &w).await?.0})),
            ("DELETE", Some(id)) if id > 0 => {
                notes::edit(site, Edit::Remove(id), &w).await?;
                Ok(json(200, &obj! {"site": host, "id": id, "deleted": true}))
            }
            _ => fail(405, "method_not_allowed", format!("{} {} is not an annotations route.", self.req.method, self.path), "GET/POST /api/v1/annotations, PATCH/DELETE /api/v1/annotations/<id>."),
        }
    }

    // ------------------------------------------------------------------------------------- files, queries

    async fn raw_day(&self, site: &Site<'_>, day: &str, format: &'static str) -> Res<Resp> {
        let tz = &self.env.cfg.tz;
        let today = local_date(self.now, tz);
        let refuse = |e: &str, m: String, hint: &str| Ok(json(400, &obj! {"error": e, "message": m, "hint": hint}));
        if !is_date(day) {
            return refuse("bad_day", format!("{day} is not a date."), "A local date YYYY-MM-DD in the site's time zone.");
        }
        if *day > today[..] {
            return refuse("future_day", format!("{day} is after today ({today} in {tz})."), "Ask for today or earlier days; a day before the first event is an empty file.");
        }
        // DuckDB may ask for one file three times: a host with memory keeps the last ones
        let v = &site.view().await?;
        let (a, b) = raw::utc_days(day, tz);
        let Data { rows, .. } = site.data(v, Want { days: Some((a, b)), ..Want::default() }).await?;
        let segs: Vec<&str> = rows.iter().flat_map(|r| &r.segs).map(|g| &g.k[..]).collect();
        let last = v.tail().iter().filter(|e| (a..b).contains(&e.day)).last().map_or(0, |e| e.id);
        let key = format!("raw|{}/{day}.{format}/{tz}/{}/{last}", site.host, segs.join(","));
        let f: Arc<(Vec<u8>, usize)> = match self.env.cache.get(&key) {
            Some(f) => f,
            None => {
                let f = Arc::new(raw::file(site, v, day, format, tz).await?);
                self.env.cache.put(key, f.clone(), f.0.len());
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
    async fn query(&self) -> Res<Resp> {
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
            let now = b.get("rt").and_then(|r| r.get("now")).and_then(J::num).filter(|_| self.env.test).map_or(self.now, |n| n as i64);
            let a = Ask { have: hv.as_deref(), rt: (h == own && truthy("rt")).then_some(now), meta: h == own && truthy("meta"), opts: Opts { rollups: b.get("use_rollups") != Some(&J::Bool(false)), ..Opts::default() }, ..Ask::default() };
            let site = self.site(h)?;
            let r = serve(&site, &site.view().await?, &sub, a).await?;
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

    async fn test(&self, site: &Site<'_>) -> Res<Resp> {
        let ok = Ok(json(200, &obj! {"ok": true}));
        match &self.path[10..] {
            "bulk" => {
                let b = self.body()?;
                let (mut n, mut to) = (0, BTreeMap::<String, Vec<NewRec>>::new());
                for it in b.arr().unwrap_or(&[]) {
                    let b = |k: &str| it.s(k).as_bytes();
                    let facts = Facts { body: b("body"), ua: b("ua"), ip: b("ip"), country: b("country"), city: b("city"), ts: it.i("ts"), salt: ZERO_SALT, sites: Some(bytes(&self.env.cfg.sites)), keep: bytes(&self.env.cfg.url_params) };
                    let s = self.sort(&facts, it.s("ua"), it.s("sig"), false).await?;
                    if let Some((host, recs)) = s.to.filter(|_| s.refused.is_none()) {
                        n += 1;
                        to.entry(host).or_default().extend(recs);
                    }
                }
                for (h, recs) in to {
                    if !self.site(&h)?.append(recs, true).await {
                        return Err(E::Internal("the bulk load was not stored".into()));
                    }
                }
                Ok(json(200, &obj! {"ok": true, "n": n}))
            }
            "fxclear" => {
                self.env.cache.clear();
                ok
            }
            "salts" => site.drop_salts(self.now).await.and(ok),
            "stats" => Ok(json(200, &site.stats().await?)),
            // the host does these, if they mean something to it
            "advance" | "drop" | "pause" => ok,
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

fn titled(s: &Titled, dim: &str, rows: &mut [v1::Row]) {
    if ["path", "entry_page", "exit_page"].contains(&dim) {
        rows.iter_mut().for_each(|r| r.title = s.get(&r.key).cloned());
    }
}
fn rows(r: &serve_rows::Rows) -> Vec<Vec<v1::Row>> {
    r.iter().map(|x| x.as_ref().map_or(vec![], |v| v1::rows_of(&J::Arr(v.clone())))).collect()
}
mod serve_rows {
    pub type Rows = Vec<Option<Vec<crate::js::J>>>;
}
/// One list of a filter set nobody else asks for: from its few columns, not from a block of a dozen lists per day. The
/// days before today do not change, so their part is kept; visitors of different UTC days differ, so the parts add up.
async fn extra(site: &Site<'_>, v: &View, p: &v1::Plan, mediums: &[v1::Row], now: i64) -> Res<Option<Vec<v1::Row>>> {
    let Some(q) = p.second(mediums) else { return Ok(None) };
    let (from, to) = (q.i("from"), q.i("to"));
    let today = (now.div_euclid(DAY_US) * DAY_US).min(to).max(from);
    let mut sum: BTreeMap<String, v1::M> = BTreeMap::new();
    for (a, b, keep) in [(from, today, true), (today, to, false)].into_iter().filter(|x| x.0 < x.1) {
        let ask = Ask { keep, opts: Opts { fx: false, ..Opts::default() }, ..Ask::default() };
        for r in rows(&serve(site, v, &[q.clone().with("from", a).with("to", b)], ask).await?.rows).remove(0) {
            sum.entry(r.key).or_default().add3(&r.m);
        }
    }
    Ok(Some(sum.into_iter().map(|(key, m)| v1::Row { key, m, ..Default::default() }).collect()))
}
/// the site's first local date with data, only asked for by the period "all"
fn first_day(v: &View, q: &v1::Q, tz: &str) -> Option<String> {
    (q.period == "all").then(|| v.oldest()).flatten().map(|t| local_date(t, tz))
}
fn realtime_of(t: &Titled, rt: &J) -> J {
    let mut pages = v1::rows_of(rt.get("pages").unwrap_or(&J::Null));
    titled(t, "path", &mut pages);
    let v = rt.get("totals").map_or(0, |t| t.i("visitors"));
    obj! {"visitors": v, "pages": pages.iter().map(v1::Row::json).collect::<Vec<_>>()}
}
pub async fn realtime(site: &Site<'_>, v: &View, now: i64) -> Res<J> {
    let d = site.data(v, Want { days: Some(days(&[], Some(now))), titles: true, ..Want::default() }).await?;
    let r = serve(site, v, &[], Ask { rt: Some(now), ..Ask::default() }).await?;
    Ok(realtime_of(&d.titles, &r.rt.unwrap_or(J::Null)))
}

pub async fn overview(site: &Site<'_>, v: &View, x: &v1::OvReq, tz: &str, now: i64, all_notes: bool) -> Res<J> {
    let first = first_day(v, &x.q, tz);
    let p = v1::plan_overview(&site.host, tz, now, &x.q, first.as_deref());
    let rt = x.rt.then_some(now);
    let today = local_midnight(&local_date(now, tz), tz);
    // every table of the answer in one batch
    let counters = slots(today.min(p.r.prev_from_us).min(p.r.from_us), now + SLOT_US);
    let d = site.data(v, Want { days: Some(days(&p.queries, rt)), slots: Some(counters), titles: true }).await?;
    // a new title or note alone changes the etag too; "p": the public notes only
    let (tv, nv) = (d.titles.ver, v.notes.ver);
    let mut suffix = String::new();
    if tv > 0 {
        suffix += &format!(".t{tv}");
    }
    if nv > 0 {
        suffix += &format!(".n{nv}{}", if all_notes { "" } else { "p" });
    }
    let have = x.have.as_deref().and_then(|h| h.strip_suffix(&suffix[..]));
    let r = serve(site, v, &p.queries, Ask { rt, combined: Some((&v1::combined_etag, have)), ..Ask::default() }).await?;
    let etag = r.etag.unwrap_or_default();
    let dropped = obj! {"today": dropped(&d.side, today, now + 1), "period": dropped(&d.side, p.r.from_us, p.r.to_us.min(now + 1))};
    let agents = x.q.agent_path().map(|path| agents_block(&d.side, &d.titles, &p.r, now, path));
    let mut config = v1::config(&site.host, tz, now);
    if !v.has_data() {
        config.set("no_data_yet", true);
    }
    let head = obj! {"etag": format!("{etag}{suffix}"), "config": config}.with_opt("realtime", r.rt.map(|t| realtime_of(&d.titles, &t))).with("dropped", dropped).with("agents", agents);
    if have == Some(&etag[..]) {
        return Ok(head.with("same", true));
    }
    let rs = rows(&r.rows);
    let ex = extra(site, v, &p, &rs[v1::MEDIUM_AT], now).await?;
    let mut o = v1::overview(&p, &rs, ex);
    o.lists.iter_mut().for_each(|(dim, l)| titled(&d.titles, dim, &mut l.rows));
    Ok(o.json(head).with("annotations", v.notes.list(&p.r.from, &p.r.to, all_notes)))
}

pub async fn list(site: &Site<'_>, v: &View, x: &v1::ListReq, tz: &str, now: i64) -> Res<J> {
    let first = first_day(v, &x.q, tz);
    if v1::AGENT_DIMS.contains(&&x.dim[..]) {
        let r = v1::ranges(&x.q, tz, now, first.as_deref());
        let d = site.data(v, Want { slots: Some(slots(r.from_us, r.to_us.min(now + SLOT_US))), titles: true, ..Want::default() }).await?;
        return Ok(agent_list(&d.side, &d.titles, x, &r, now));
    }
    let p = v1::plan_list(&site.host, tz, now, x, first.as_deref());
    let d = site.data(v, Want { days: Some(days(&p.queries, None)), titles: true, ..Want::default() }).await?;
    let rs = rows(&serve(site, v, &p.queries, Ask::default()).await?.rows);
    let ex = if x.dim == "channel" { extra(site, v, &p, &rs[2], now).await? } else { None };
    let mut page = v1::list(x, &rs, ex);
    titled(&d.titles, &x.dim, &mut page.rows);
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
    let mut l: Vec<Agent> = s.agent_hits(a, b, path).into_iter().map(|(id, (hits, events))| Agent { id, name: traffic::label(id), hits, events, visitors: path.is_none().then(|| v.get(id).copied().unwrap_or(0)) }).collect();
    l.sort_by(|x, y| y.hits.cmp(&x.hits).then(y.events.cmp(&x.events)).then(x.id.cmp(y.id)));
    l
}
fn agent_json(x: &Agent) -> J {
    obj! {"key": x.id, "name": &x.name, "hits": x.hits, "events": x.events, "visitors": x.visitors}
}
/// pages (kind 0) or events (1), most hits first: (json, texts to search in)
fn agent_pages(s: &Side, titles: &Titled, a: i64, b: i64, kind: u8, agent: Option<&str>, path: Option<&str>) -> Vec<(J, Vec<String>)> {
    let mut l = s.agent_keys(a, b, kind, agent, path);
    l.sort_by(|x, y| y.1.cmp(&x.1).then_with(|| cmp16(x.0, y.0)));
    l.into_iter().map(|(key, hits, agents)| {
        let t = (kind == 0).then(|| titles.get(key)).flatten();
        (obj! {"key": key, "hits": hits, "agents": agents}.with_opt("title", t), [key].into_iter().map(String::from).chain(t.cloned()).collect())
    }).collect()
}
fn slots(from: i64, to: i64) -> (i64, i64) {
    (from.div_euclid(SLOT_US), to.div_euclid(SLOT_US))
}
fn agents_block(s: &Side, titles: &Titled, r: &v1::Ranges, now: i64, path: Option<&str>) -> J {
    let (a, b) = slots(r.from_us, r.to_us.min(now + SLOT_US));
    let (pa, pb) = slots(r.prev_from_us, r.prev_clip_us);
    let (cur, prev) = (agent_rows(s, a, b, path), agent_rows(s, pa, pb, path));
    let sum = |v: &[Agent]| obj! {"hits": v.iter().map(|x| x.hits).sum::<i64>(), "events": v.iter().map(|x| x.events).sum::<i64>(), "visitors": path.is_none().then(|| v.iter().filter_map(|x| x.visitors).sum::<i64>())};
    let pages = agent_pages(s, titles, a, b, 0, None, path);
    sum(&cur).with("prev", sum(&prev)).with("top", cur.iter().take(5).map(agent_json).collect::<Vec<_>>()).with("agents_total", cur.len())
        .with("pages", pages.iter().take(5).map(|x| x.0.clone()).collect::<Vec<_>>()).with("pages_total", pages.len()).with_opt("path", path)
}
fn agent_list(s: &Side, titles: &Titled, x: &v1::ListReq, r: &v1::Ranges, now: i64) -> J {
    let (a, b) = slots(r.from_us, r.to_us.min(now + SLOT_US));
    let path = x.q.agent_path().flatten();
    let agent = x.agent.as_deref();
    let mut l: Vec<(J, Vec<String>)> = match &x.dim[..] {
        "agent" => agent_rows(s, a, b, path).iter().filter(|r| agent.is_none_or(|g| g == r.id)).map(|r| (agent_json(r), vec![r.id.to_string(), r.name.clone()])).collect(),
        "agent_event" => agent_pages(s, titles, a, b, 1, agent, None),
        _ => agent_pages(s, titles, a, b, 0, agent, path),
    };
    let q = x.search.to_lowercase();
    l.retain(|r| q.is_empty() || r.1.iter().any(|t| t.to_lowercase().contains(&q)));
    obj! {"rows": l.iter().take(x.limit).map(|r| r.0.clone()).collect::<Vec<_>>(), "total": l.len(), "range": r.json()}
}

/// the dashboard's address for one site
pub fn dashboard(c: &Ctx, site: &str) -> String {
    let o = &c.req.origin;
    if c.hostname() == site { format!("{o}/_a/") } else { format!("{o}/_a/?site={}", uri(site)) }
}
