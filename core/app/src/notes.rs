//! Chart notes ("annotations"): checks, rules and storage (src/core/notes.ts, src/adapters/do/notes.ts).
//! A site's notes are one small JSON document, replaced as a whole on every edit if nobody else changed it meanwhile.
use crate::core::{bad_arg, fail, Fail, Res, E};
use crate::js::{cut16, len16, J};
use crate::keys::Who;
use crate::time::{add_days, is_date, iso_ms, local_date};
use crate::obj;
use std::sync::Arc;
use crate::site::{Site, View, NOTES};
use crate::store::{Op, Reply};

const TEXT_MAX: usize = 280;
const URL_MAX: usize = 500;
/// spam guards: per local day and per site
const PER_DAY: usize = 10;
const MAX: usize = 5000;

#[derive(Clone, Debug)]
struct Note {
    id: i64,
    date: String,
    time: Option<String>,
    text: String,
    url: Option<String>,
    author: String,
    by: String,
    token: Option<String>,
    public: bool,
    created: i64,
    updated: i64,
}
impl Note {
    fn json(&self) -> J {
        obj! {"id": self.id, "date": &self.date}
            .with_opt("time", self.time.clone())
            .with("text", &self.text)
            .with_opt("url", self.url.clone())
            .with("author", &self.author)
            .with("by", &self.by)
            .with("visibility", if self.public { "public" } else { "private" })
            .with("created", iso_ms(self.created))
            .with("updated", iso_ms(self.updated))
    }
    fn stored(&self) -> J {
        obj! {"id": self.id, "date": &self.date, "time": self.time.clone(), "text": &self.text, "url": self.url.clone(), "author": &self.author, "by": &self.by, "token": self.token.clone(),
            "public": self.public, "created": self.created, "updated": self.updated}
    }
    fn load(j: &J) -> Note {
        let opt = |k| j.get(k).and_then(J::str).map(String::from);
        Note { id: j.i("id"), date: j.s("date").into(), time: opt("time"), text: j.s("text").into(), url: opt("url"), author: j.s("author").into(), by: j.s("by").into(), token: opt("token"),
            public: j.b("public"), created: j.i("created"), updated: j.i("updated") }
    }
}

/// who writes: the owner in the dashboard, or an agent
pub struct Writer {
    by: &'static str,
    author: String,
    owner: bool,
    token: Option<String>,
}
impl Writer {
    /// over MCP even the owner's key is an agent, with the owner's rights
    pub fn of(w: &Who, mcp: bool) -> Writer {
        let owner = w.role == "owner";
        Writer { by: if owner && !mcp { "owner" } else { "agent" }, author: if owner && mcp { "agent".into() } else { w.name.clone() }, owner, token: w.id.clone() }
    }
}

/// the fields a request may set; None: not sent
#[derive(Default, Clone)]
pub struct Input {
    date: Option<String>,
    time: Option<Option<String>>,
    text: Option<String>,
    url: Option<Option<String>>,
    public: Option<bool>,
}

fn show(v: Option<&J>) -> String {
    v.map_or("undefined".into(), J::to_string)
}
fn text(v: &J) -> Res<String> {
    let Some(s) = v.str() else { return bad_arg("text must be a string.", format!("A short note, at most {TEXT_MAX} characters, e.g. \"Posted to Hacker News\"."), &[]) };
    let t = s.split(|c: char| c.is_whitespace() || c == '\u{feff}').filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ");
    if t.is_empty() {
        return bad_arg("text is empty.", "Say what happened, e.g. \"Newsletter sent\".", &[]);
    }
    if t.chars().count() > TEXT_MAX {
        return bad_arg(format!("text is longer than {TEXT_MAX} characters."), "Keep it to one line; put details behind url.", &[]);
    }
    Ok(t)
}
fn url(v: &J) -> Res<Option<String>> {
    if *v == J::Null || v.str() == Some("") {
        return Ok(None);
    }
    let Some(s) = v.str().filter(|s| len16(s) <= URL_MAX) else { return bad_arg(format!("url must be a string of at most {URL_MAX} characters."), "An http(s) link, e.g. the HN thread.", &[]) };
    let s = s.trim();
    let scheme = s.split(':').next().unwrap_or("").to_ascii_lowercase();
    let named = s.contains(':') && scheme.starts_with(|c: char| c.is_ascii_alphabetic()) && scheme.chars().all(|c| c.is_ascii_alphanumeric() || "+-.".contains(c));
    if named && scheme != "http" && scheme != "https" {
        return bad_arg("url must be http(s).", "An absolute http(s) URL.", &[]);
    }
    let not = || bad_arg(format!("url {v} is not a URL."), "An absolute http(s) URL.", &[]);
    if !named {
        return not();
    }
    let rest = s[scheme.len() + 1..].trim_start_matches(['/', '\\']);
    let at = rest.find(['/', '?', '#', '\\']).unwrap_or(rest.len());
    let (host, tail) = rest.split_at(at);
    if host.is_empty() || host.contains(|c: char| c.is_whitespace() || c.is_control() || "<>^|%".contains(c)) {
        return not();
    }
    // the form a browser gives it: lower-case host, a path, no raw spaces or quotes
    let mut out = format!("{scheme}://{}", host.to_lowercase());
    if !tail.starts_with('/') {
        out.push('/');
    }
    for c in tail.chars().filter(|c| !matches!(c, '\t' | '\n' | '\r')) {
        if c.is_ascii_graphic() && !"\"<>`".contains(c) {
            out.push(c);
        } else {
            c.encode_utf8(&mut [0; 4]).bytes().for_each(|b| out.push_str(&format!("%{b:02X}")));
        }
    }
    Ok(Some(out))
}
fn date(v: Option<&J>, today: &str) -> Res<String> {
    let Some(d) = v.and_then(J::str).filter(|d| is_date(d)) else { return bad_arg(format!("date {} is not a local date.", show(v)), format!("YYYY-MM-DD in the site's time zone, e.g. \"{today}\"."), &[]) };
    if *d > add_days(today, 366)[..] {
        return bad_arg(format!("date {d} is more than a year ahead."), format!("Today is {today}."), &[]);
    }
    Ok(d.into())
}
fn time(v: &J) -> Res<Option<String>> {
    if *v == J::Null || v.str() == Some("") {
        return Ok(None);
    }
    let ok = |s: &&str| {
        let b = s.as_bytes();
        b.len() == 5 && b[2] == b':' && [0, 1, 3, 4].iter().all(|i| b[*i].is_ascii_digit()) && s[..2] < *"24" && b[3] < b'6'
    };
    match v.str().filter(ok) {
        Some(s) => Ok(Some(s.into())),
        None => bad_arg(format!("time {v} is not HH:MM."), "A local time, e.g. \"14:30\", or leave it out.", &[]),
    }
}

/// `patch`: only the fields sent; else a new note, which needs date and text
pub fn parse(b: &J, today: &str, patch: bool) -> Res<Input> {
    let J::Obj(o) = b else { return bad_arg("The body must be a JSON object.", "Example: {\"date\": \"2026-11-12\", \"text\": \"Posted to Hacker News\"}.", &[]) };
    if let Some((k, _)) = o.iter().find(|x| !["site", "date", "time", "text", "url", "visibility", "now", "id"].contains(&&x.0[..])) {
        return bad_arg(format!("Unknown field {k}."), "Fields: date, time, text, url, visibility.", &[]);
    }
    if !patch && b.get("date").is_none() {
        return bad_arg("date is required.", format!("The local date of the event, e.g. \"{today}\"."), &[]);
    }
    let mut p = Input::default();
    if let Some(v) = b.get("date") {
        p.date = Some(date(Some(v), today)?);
    }
    if let Some(v) = b.get("time") {
        p.time = Some(time(v)?);
    }
    if !patch || b.get("text").is_some() {
        p.text = Some(text(b.get("text").unwrap_or(&J::Null))?);
    }
    if let Some(v) = b.get("url") {
        p.url = Some(url(v)?);
    }
    if let Some(v) = b.get("visibility") {
        p.public = Some(match v.str() {
            _ if *v == J::Null => false,
            Some("public") => true,
            Some("private") => false,
            _ => return bad_arg(format!("visibility {v} is not one of private, public."), "private (default: only keys see it) or public (also the public dashboard).", &[]),
        });
    }
    if patch && p.date.is_none() && p.time.is_none() && p.text.is_none() && p.url.is_none() && p.public.is_none() {
        return bad_arg("Nothing to change.", "Send one or more of date, time, text, url, visibility.", &[]);
    }
    Ok(p)
}
pub fn parse_range(from: Option<&J>, to: Option<&J>) -> Res<(String, String)> {
    let get = |v: Option<&J>, d: &str| v.filter(|v| **v != J::Null).map_or(Some(d.to_string()), |v| v.str().filter(|s| is_date(s)).map(String::from));
    match (get(from, "2000-01-01"), get(to, "2099-12-31")) {
        (Some(f), Some(t)) if f <= t => Ok((f, t)),
        _ => bad_arg("from/to must be local dates YYYY-MM-DD with from <= to.", "Or leave them out for every note.", &[]),
    }
}

#[derive(Clone, Debug)]
pub struct Notes {
    /// grows with every edit; part of the overview's etag
    pub ver: i64,
    next: i64,
    v: Vec<Note>,
}
impl Default for Notes {
    fn default() -> Notes {
        Notes { ver: 0, next: 1, v: vec![] }
    }
}
pub enum Edit {
    Create(Input),
    Update(i64, Input),
    Remove(i64),
}
impl Notes {
    pub fn read(b: &[u8]) -> Option<Notes> {
        let j = J::parse(b).ok().filter(|j| j.i("format") == 1 && j.get("notes").is_some())?;
        Some(Notes { ver: j.i("ver"), next: j.i("next"), v: j.list("notes").iter().map(Note::load).collect() })
    }
    fn text(&self) -> Vec<u8> {
        let j = obj! {"format": 1, "ver": self.ver, "next": self.next, "notes": self.v.iter().map(Note::stored).collect::<Vec<_>>()};
        (j.to_string() + "\n").into_bytes()
    }
    pub fn list(&self, from: &str, to: &str, all: bool) -> J {
        let mut v: Vec<&Note> = self.v.iter().filter(|n| (from..=to).contains(&&n.date[..]) && (all || n.public)).collect();
        v.sort_by_key(|n| (&n.date, &n.time, n.id));
        J::Arr(v.into_iter().map(Note::json).collect())
    }
    fn may(w: &Writer, n: Option<&Note>, public: Option<bool>) -> Res<()> {
        if public == Some(true) && !w.owner {
            return fail(403, "owner_only", "Only the owner can make a note public.", "Write it as private; the owner can publish it from the dashboard.");
        }
        if n.is_some_and(|n| !w.owner && n.token != w.token) {
            return fail(403, "not_yours", "This token can change only the notes it wrote.", "List notes with the annotations tool; the owner edits the others.");
        }
        Ok(())
    }
    fn at(&self, id: i64) -> Res<usize> {
        self.v.iter().position(|n| n.id == id).ok_or_else(|| {
            E::Fail(Box::new(Fail { status: 404, code: "not_found", message: format!("No note {id}."), hint: "List the notes (GET /api/v1/annotations, or the annotations tool) for their ids.".into(), valid: None }))
        })
    }
    fn on(&self, d: &str) -> usize {
        self.v.iter().filter(|n| n.date == d).count()
    }
    /// (the note or null, was anything changed)
    fn edit(&mut self, e: &Edit, w: &Writer, now_ms: i64) -> Res<(J, bool)> {
        let j = match e {
            Edit::Create(p) => {
                Self::may(w, None, p.public)?;
                let (date, text) = (p.date.clone().unwrap_or_default(), p.text.clone().unwrap_or_default());
                if let Some(n) = self.v.iter().find(|n| n.date == date && n.text == text) {
                    return Ok((n.json(), false)); // an agent's retry, not a second event
                }
                if self.on(&date) >= PER_DAY {
                    return fail(429, "too_many", format!("{date} already has {PER_DAY} notes."), "One note per event: update an existing note instead.");
                }
                if self.v.len() >= MAX {
                    return fail(429, "too_many", format!("This site has {MAX} notes."), "Delete old ones first.");
                }
                let n = Note { id: self.next, date, time: p.time.clone().flatten(), text, url: p.url.clone().flatten(), author: cut16(&w.author, 64).into(), by: w.by.into(), token: w.token.clone(), public: p.public == Some(true), created: now_ms, updated: now_ms };
                let j = n.json();
                self.v.push(n);
                self.next += 1;
                j
            }
            Edit::Update(id, p) => {
                let i = self.at(*id)?;
                Self::may(w, Some(&self.v[i]), p.public)?;
                if let Some(d) = p.date.as_ref().filter(|d| **d != self.v[i].date && self.on(d) >= PER_DAY) {
                    return fail(429, "too_many", format!("{d} already has {PER_DAY} notes."), "One note per event.");
                }
                let n = &mut self.v[i];
                n.date = p.date.clone().unwrap_or(std::mem::take(&mut n.date));
                n.time = p.time.clone().unwrap_or(n.time.take());
                n.text = p.text.clone().unwrap_or(std::mem::take(&mut n.text));
                n.url = p.url.clone().unwrap_or(n.url.take());
                n.public = p.public.unwrap_or(n.public);
                n.updated = now_ms;
                n.json()
            }
            Edit::Remove(id) => {
                let i = self.at(*id)?;
                Self::may(w, Some(&self.v[i]), None)?;
                self.v.remove(i);
                J::Null
            }
        };
        self.ver += 1;
        Ok((j, true))
    }
}
pub async fn load(site: &Site<'_>) -> Res<Arc<Notes>> {
    match site.io.one(Op::Doc { key: site.key(NOTES) }).await? {
        Reply::Doc(d) => site.notes_of(d),
        _ => Err(E::Internal("the notes".into())),
    }
}
/// changes the site's notes; done again when somebody else changed them in between
pub async fn edit(site: &Site<'_>, e: Edit, w: &Writer) -> Res<(J, bool)> {
    for _ in 0..20 {
        let Reply::Doc(d) = site.io.one(Op::Doc { key: site.key(NOTES) }).await? else { break };
        let expect = d.as_ref().map(|d| d.0.clone());
        let mut n = (*site.notes_of(d)?).clone();
        let r = n.edit(&e, w, site.env.now / 1000)?;
        if !r.1 {
            return Ok(r);
        }
        if let Reply::Swapped(true) = site.io.one(Op::Swap { key: site.key(NOTES), expect, data: n.text() }).await? {
            return Ok(r);
        }
    }
    Err(E::Internal("the notes keep changing".into()))
}

/// the MCP tools `annotations` and `annotate`; w: None when the key may not write
pub async fn tool(name: &str, a: &J, site: &Site<'_>, v: &View, tz: &str, now: i64, w: Option<Writer>) -> Res<J> {
    let today = local_date(now, tz);
    let host = &site.host;
    if name == "annotations" {
        let (d0, d1) = (J::from(add_days(&today, -89)), J::from(&today));
        let (from, to) = parse_range(Some(a.has("from").unwrap_or(&d0)), Some(a.has("to").unwrap_or(&d1)))?;
        let l = v.notes.list(&from, &to, true);
        return Ok(obj! {"site": host, "tz": tz, "from": from, "to": to, "annotations": l});
    }
    let Some(w) = w else {
        return fail(403, "read_only", "This key can read but not annotate.", format!("Ask the owner for a token with scope annotate: `{} create --scope annotate` (or POST /api/tokens {{\"scope\": \"annotate\"}}).", site.env.words.token));
    };
    let action = a.has("action").cloned().unwrap_or("create".into());
    let fields = J::Obj(match a {
        J::Obj(o) => o.iter().filter(|x| !["action", "site", "id"].contains(&&x.0[..])).cloned().collect(),
        _ => vec![],
    });
    let id = a.get("id").and_then(J::num).filter(|n| n.fract() == 0.0 && *n > 0.0).map(|n| n as i64);
    let need = |act: &str| id.map_or_else(|| bad_arg(format!("{act} needs id (an integer)."), "The annotations tool lists the ids.", &[]), Ok);
    match action.str() {
        Some("create") => {
            let (n, new) = edit(site, Edit::Create(parse(&fields, &today, false)?), &w).await?;
            let r = obj! {"site": host};
            let r = if new { r.with("created", true) } else { r.with("duplicate", true).with("message", "The same note already exists on that date; nothing was added.") };
            Ok(r.with("annotation", n))
        }
        Some("delete") => {
            let id = need("delete")?;
            edit(site, Edit::Remove(id), &w).await?;
            Ok(obj! {"site": host, "id": id, "deleted": true})
        }
        Some("update") => {
            let id = need("update")?;
            let p = parse(&fields, &today, true)?;
            Ok(obj! {"site": host, "updated": true, "annotation": edit(site, Edit::Update(id, p), &w).await?.0})
        }
        _ => bad_arg(format!("action {action} is not create, update or delete."), "Default: create.", &[]),
    }
}
