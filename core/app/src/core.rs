//! hbcore's one entry point with JSON in and out, and the error every request can end with.
use crate::js::J;
use crate::obj;
use hbcore::api;
use hbcore::ingest::{Built, Facts};

pub mod op {
    pub const PLAN: u32 = 3;
    pub const INFO: u32 = 5;
    pub const EVENTS: u32 = 6;
    pub const PART: u32 = 7;
    pub const MERGE: u32 = 8;
    pub const DAY_ROLLUP: u32 = 10;
    pub const FX_COLS: u32 = 12;
    pub const FORGET: u32 = 14;
}

#[derive(Debug)]
pub enum E {
    /// the request's fault: 400
    Bad(String),
    /// ours: 500, logged
    Internal(String),
    /// an answer that says what to do about it (notes, keys, MCP tools)
    Fail(Box<Fail>),
}
#[derive(Debug)]
pub struct Fail {
    pub status: u16,
    pub code: &'static str,
    pub message: String,
    pub hint: String,
    pub valid: Option<Vec<String>>,
}
impl Fail {
    /// the MCP form
    pub fn json(&self) -> J {
        obj! {"code": self.code, "message": &self.message, "hint": &self.hint}.with_opt("valid_values", self.valid.clone())
    }
}
pub fn fail<T>(status: u16, code: &'static str, message: impl Into<String>, hint: impl Into<String>) -> Res<T> {
    Err(E::Fail(Box::new(Fail { status, code, message: message.into(), hint: hint.into(), valid: None })))
}
/// a bad argument with the values that would do
pub fn bad_arg<T>(message: impl Into<String>, hint: impl Into<String>, valid: &[&str]) -> Res<T> {
    let valid = (!valid.is_empty()).then(|| valid.iter().map(|s| s.to_string()).collect());
    Err(E::Fail(Box::new(Fail { status: 400, code: "bad_argument", message: message.into(), hint: hint.into(), valid })))
}
pub type Res<T> = Result<T, E>;
/// what the storage could not do
impl From<String> for E {
    fn from(e: String) -> E {
        E::Internal(e)
    }
}
impl std::fmt::Display for E {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str(match self {
            E::Bad(s) | E::Internal(s) => s,
            E::Fail(x) => &x.message,
        })
    }
}

/// Calls hbcore. An op it rejects is Bad with its error name, except for damaged data.
pub fn call(op: u32, req: &J, bufs: &[&[u8]]) -> Res<(J, Vec<Vec<u8>>)> {
    let msg = api::write_msg(req.to_string().as_bytes(), bufs);
    let (ok, out) = match api::call(op, &msg) {
        Ok(o) => (true, o),
        Err(o) => (false, o),
    };
    let m = api::parse_msg(&out).map_err(|e| E::Internal(e.name().into()))?;
    let j = J::parse(m.json).map_err(E::Internal)?;
    if !ok {
        return Err(refused(j.s("error")));
    }
    Ok((j, m.bufs.iter().map(|b| b.to_vec()).collect()))
}

fn refused(e: &str) -> E {
    if e == "BadEncoding" || e == "OutOfMemory" { E::Internal(e.into()) } else { E::Bad(e.into()) }
}
impl From<hbcore::Error> for E {
    fn from(e: hbcore::Error) -> E {
        refused(e.name())
    }
}

/// One hit through hbcore's ingest, called directly: as JSON through `call`, writing and reading the message cost more
/// than the work. (what it is, the event's record)
pub fn ingest(f: &Facts) -> Res<(Built, Vec<u8>)> {
    let mut rec = Vec::new();
    match hbcore::ingest::build(f, &mut rec) {
        Ok(b) => Ok((b, rec)),
        Err(e) => Err(E::Bad(e.name().into())),
    }
}

/// length-prefixed concatenation, the core's framing for event records
pub fn frame<'a>(recs: impl Iterator<Item = &'a [u8]>) -> Vec<u8> {
    let mut o = Vec::new();
    for r in recs {
        o.extend_from_slice(&(r.len() as u32).to_le_bytes());
        o.extend_from_slice(r);
    }
    o
}
