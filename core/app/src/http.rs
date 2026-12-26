//! A request and an answer, as the host hands them over.
use crate::js::{unuri, J};

/// what only the host can know about who sent a page view
#[derive(Clone, Debug, Default)]
pub struct Client {
    pub ip: String,
    /// ISO 3166-1 alpha-2, or empty
    pub country: String,
    pub city: String,
    /// the address belongs to a network whose hits are bots
    pub bot_network: bool,
}
#[derive(Clone, Debug, Default)]
pub struct Req {
    pub method: String,
    /// without the query, as sent
    pub path: String,
    pub query: String,
    /// names in lower case
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
    /// scheme://host the client used
    pub origin: String,
    /// needed for POST /api/event only
    pub client: Client,
}
impl Req {
    /// a header, by its lower-case name; the first one
    pub fn header(&self, k: &str) -> Option<&str> {
        self.headers.iter().find(|h| h.0 == k).map(|h| &h.1[..])
    }
    /// all headers of one name as one list
    pub fn header_list(&self, k: &str) -> String {
        self.headers.iter().filter(|h| h.0 == k).map(|h| &h.1[..]).collect::<Vec<_>>().join(",")
    }
    /// a query parameter; the first one
    pub fn param(&self, k: &str) -> Option<String> {
        let dec = |s: &str| unuri(s, true).unwrap_or_else(|| s.to_string());
        self.query.split('&').map(|p| p.split_once('=').unwrap_or((p, ""))).find(|p| dec(p.0) == k).map(|p| dec(p.1))
    }
    pub fn json(&self) -> Result<J, String> {
        // a byte-order mark is not part of the text
        J::parse(self.body.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&self.body))
    }
    /// the path without the /_a prefix
    pub fn route(&self) -> &str {
        self.path.strip_prefix("/_a").filter(|p| p.starts_with('/')).unwrap_or(&self.path)
    }
}

pub struct Resp {
    pub status: u16,
    pub headers: Vec<(&'static str, String)>,
    pub body: Vec<u8>,
}
impl Resp {
    pub fn new(status: u16, body: Vec<u8>) -> Resp {
        Resp { status, headers: vec![], body }
    }
    pub fn with(mut self, k: &'static str, v: impl Into<String>) -> Resp {
        self.headers.push((k, v.into()));
        self
    }
    pub fn has(&self, k: &str) -> bool {
        self.headers.iter().any(|h| h.0 == k)
    }
}
