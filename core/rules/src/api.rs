//! The rules as ops of hbcore's one call (src/core/wasm.ts is the caller); every other op goes on to hbcore.
//!
//! 20 sort: an `ingest` request and signature, network (the mode), asn -> {class: "agent", site, agent, via, event, key,
//!    title?}, {class: "bot", site, reason, why} or {class: "person", site}: the one crossing a hit makes in the Worker
//! 21 channels: {hosts: [..], mediums: [..]} -> the same two lists with the channel of each
//! 22 labels: {ids: [..]} -> {labels: [..]}
use crate::traffic::Sorted;
use crate::{channels, networks, traffic};
use alloc::vec::Vec;
pub use hbcore::api::write_msg;
use hbcore::api::{facts, reply, request};
use hbcore::json::{self, write_str, Doc};
use hbcore::Result;

/// Runs one op; Err carries the reply too (`{"error":"Name"}`).
pub fn call(op: u32, req: &[u8]) -> core::result::Result<Vec<u8>, Vec<u8>> {
    match op {
        20 => reply(request(req).and_then(sort)),
        21 => reply(request(req).and_then(channel_lists)),
        22 => reply(request(req).and_then(labels)),
        _ => hbcore::api::call(op, req),
    }
}

fn sort(req: &[u8]) -> Result<Vec<u8>> {
    let doc = json::parse(req)?;
    let [signature, network, asn] = doc.fields(0, ["signature", "network", "asn"])?;
    let text = |f| doc.str_or(f, b"").map(|b| core::str::from_utf8(b).unwrap_or(""));
    let bot_network = networks::is_bot(text(network)?, u32::try_from(doc.i64_or(asn, 0)?).unwrap_or(0));
    let mut o = Out::default();
    match traffic::sort(&facts(&doc)?, text(signature)?, bot_network, &mut Vec::new())? {
        Sorted::Agent(a) => {
            o.str("class", b"agent").str("site", a.site.as_bytes()).str("agent", a.id.as_bytes()).str("via", a.via.as_bytes());
            o.key("event").extend_from_slice(if a.event { b"true" } else { b"false" });
            o.str("key", a.key.as_bytes());
            if let Some(t) = a.title {
                o.str("title", t.as_bytes());
            }
        }
        Sorted::Bot { site, reason, why } => drop(o.str("class", b"bot").str("site", site.as_bytes()).str("reason", reason.as_bytes()).str("why", why.as_bytes())),
        Sorted::Person(b) => drop(o.str("class", b"person").str("site", &b.site)),
    }
    Ok(o.end())
}

fn channel_lists(req: &[u8]) -> Result<Vec<u8>> {
    let doc = json::parse(req)?;
    let [hosts, mediums] = doc.fields(0, ["hosts", "mediums"])?;
    let mut o = Out::default();
    o.list("hosts", &doc, hosts, |h| channels::of_host(h))?;
    o.list("mediums", &doc, mediums, |m| channels::of_medium(m))?;
    Ok(o.end())
}

fn labels(req: &[u8]) -> Result<Vec<u8>> {
    let doc = json::parse(req)?;
    let [ids] = doc.fields(0, ["ids"])?;
    let mut o = Out::default();
    o.list("labels", &doc, ids, traffic::label)?;
    Ok(o.end())
}

/// a JSON object, field by field
#[derive(Default)]
struct Out(Vec<u8>);
impl Out {
    fn key(&mut self, k: &str) -> &mut Vec<u8> {
        self.0.push(if self.0.is_empty() { b'{' } else { b',' });
        write_str(&mut self.0, k.as_bytes());
        self.0.push(b':');
        &mut self.0
    }
    fn str(&mut self, k: &str, v: &[u8]) -> &mut Out {
        write_str(self.key(k), v);
        self
    }
    /// what `f` says to each text of a list of the request
    fn list(&mut self, k: &str, doc: &Doc, from: Option<usize>, f: impl Fn(&str) -> &str) -> Result<()> {
        let o = self.key(k);
        o.push(b'[');
        for (n, i) in from.map_or(Ok(Vec::new()), |i| doc.elems(i))?.into_iter().enumerate() {
            if n > 0 {
                o.push(b',');
            }
            write_str(o, f(core::str::from_utf8(doc.string(i)?).unwrap_or("")).as_bytes());
        }
        o.push(b']');
        Ok(())
    }
    fn end(mut self) -> Vec<u8> {
        self.0.push(b'}');
        write_msg(&self.0, &[])
    }
}
