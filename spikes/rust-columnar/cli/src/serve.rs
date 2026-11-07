//! `rstore serve`: a long-running JSON-lines interface for the differential and crash harnesses.
//! One request per line on stdin, one response per line on stdout:
//!   request  {"op": "...", ...}
//!   response {"ok": true, ...} or {"ok": false, "error": "...", "kind": "corrupt"|"part"|"io"|"other"}

use hstore::analysis::{FunnelQuery, RetentionQuery};
use hstore::store::rebuild_digests;
use hstore::{Error, Event, Options, Query, Store};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::io::{BufRead, Write};
use std::sync::atomic::Ordering;
use std::sync::Arc;

#[derive(Deserialize, Default)]
#[serde(default)]
struct Req {
    op: String,
    dir: String,
    segment_bytes: i64,
    cache_bytes: usize,
    auto_compact_rows: usize,
    no_compress_log: bool,
    block_rows: usize,
    codec: String,
    rebuild_buf: usize,
    rebuild_inflight: usize,
    events: Vec<Event>,
    site: String,
    day: i64,
    q: Option<Query>,
    fq: Option<FunnelQuery>,
    rq: Option<RetentionQuery>,
    use_rollups: Option<bool>,
    up_to: u64,
    path: String,
    now: i64,
}

fn kind(e: &Error) -> &'static str {
    match e {
        Error::Corrupt(_) => "corrupt",
        Error::PartCorrupt(_) => "part",
        Error::Io(..) => "io",
        _ => "other",
    }
}

fn err(e: Error) -> Value {
    json!({"ok": false, "error": e.to_string(), "kind": kind(&e)})
}

fn sha_canon_of_parts(s: &Store) -> hstore::Result<Value> {
    let (sha, w) = s.part_digests()?;
    let mut canon = BTreeMap::new();
    for (k, p) in s.part_paths() {
        let b = std::fs::read(&p).map_err(Error::from)?;
        canon.insert(k, hstore::canon::canonical_digest(&b)?);
    }
    Ok(json!({"ok": true, "sha": sha, "canon": canon, "watermark": w}))
}

pub fn main() {
    let stdin = std::io::stdin();
    let mut out = std::io::BufWriter::new(std::io::stdout().lock());
    let mut store: Option<Arc<Store>> = None;
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let resp = match serde_json::from_str::<Req>(&line) {
            Err(e) => json!({"ok": false, "error": format!("bad request: {e}"), "kind": "other"}),
            Ok(r) => handle(&mut store, r),
        };
        serde_json::to_writer(&mut out, &resp).unwrap();
        out.write_all(b"\n").unwrap();
        out.flush().unwrap();
    }
    if let Some(s) = store.take() {
        s.close();
    }
}

fn handle(store: &mut Option<Arc<Store>>, r: Req) -> Value {
    use hstore::config::*;
    let need = |store: &Option<Arc<Store>>| store.clone().ok_or_else(|| Error::msg("no store open"));
    let res: hstore::Result<Value> = (|| {
        Ok(match r.op.as_str() {
            "open" => {
                if let Some(s) = store.take() {
                    s.close();
                }
                if r.block_rows > 0 {
                    BLOCK_ROWS.store(r.block_rows, Ordering::Relaxed);
                }
                match r.codec.as_str() {
                    "fixed" => set_codec(hstore::Codec::FixedZstd),
                    "packedzstd" => set_codec(hstore::Codec::PackedZstd),
                    "packed" => set_codec(hstore::Codec::Packed),
                    _ => {}
                }
                if r.rebuild_buf > 0 {
                    REBUILD_BUFFER_BYTES.store(r.rebuild_buf, Ordering::Relaxed);
                }
                if r.rebuild_inflight > 0 {
                    REBUILD_INFLIGHT_BYTES.store(r.rebuild_inflight, Ordering::Relaxed);
                }
                let s = Store::open(&r.dir, Options { segment_bytes: r.segment_bytes, cache_bytes: r.cache_bytes, auto_compact_rows: r.auto_compact_rows, no_compress_log: r.no_compress_log, ..Default::default() })?;
                *store = Some(s);
                json!({"ok": true})
            }
            "close" => {
                if let Some(s) = store.take() {
                    s.close();
                }
                json!({"ok": true})
            }
            "append" => {
                need(store)?.append(r.events)?;
                json!({"ok": true})
            }
            "compact" => {
                need(store)?.compact()?;
                json!({"ok": true})
            }
            "rebuild" => {
                need(store)?.rebuild()?;
                json!({"ok": true})
            }
            "gc_log" => {
                need(store)?.gc_log()?;
                json!({"ok": true})
            }
            "scrub" => {
                need(store)?.scrub_log()?;
                json!({"ok": true})
            }
            "delete_site" => {
                need(store)?.delete_site(&r.site)?;
                json!({"ok": true})
            }
            "drop_before" => {
                need(store)?.drop_before(&r.site, r.day)?;
                json!({"ok": true})
            }
            "query" => {
                let s = need(store)?;
                let q = r.q.unwrap_or_default();
                let old = USE_ROLLUPS.load(Ordering::Relaxed);
                if let Some(u) = r.use_rollups {
                    USE_ROLLUPS.store(u, Ordering::Relaxed);
                }
                let h0 = ROLLUP_HITS.load(Ordering::Relaxed);
                let rows = s.query(&q);
                let hits = ROLLUP_HITS.load(Ordering::Relaxed) - h0;
                USE_ROLLUPS.store(old, Ordering::Relaxed);
                json!({"ok": true, "rows": rows?, "rollup_hits": hits})
            }
            "compare" => {
                let (cur, prev) = need(store)?.compare(&r.q.unwrap_or_default())?;
                json!({"ok": true, "cur": cur, "prev": prev})
            }
            "realtime" => json!({"ok": true, "visitors": need(store)?.realtime(&r.site, r.now)?}),
            "funnel" => json!({"ok": true, "counts": need(store)?.funnel(&r.fq.unwrap_or_default())?}),
            "retention" => json!({"ok": true, "cells": need(store)?.retention(&r.rq.unwrap_or_default())?}),
            "scan" => {
                let mut evs = vec![];
                need(store)?.scan(&r.site, &mut |e| {
                    evs.push(e);
                    Ok(())
                })?;
                json!({"ok": true, "events": evs})
            }
            "stats" => json!({"ok": true, "stats": need(store)?.stats()}),
            "part_digests" => sha_canon_of_parts(&*need(store)?)?,
            "rebuild_digests" => {
                let (sha, canon) = rebuild_digests(None, &r.dir, r.up_to)?;
                json!({"ok": true, "sha": sha, "canon": canon})
            }
            "canon" => {
                let b = std::fs::read(&r.path).map_err(Error::from)?;
                json!({"ok": true, "canon": hstore::canon::canonical_digest(&b)?})
            }
            "previous_range" => {
                let q = r.q.unwrap_or_default();
                let (f, t) = hstore::previous_range(q.from, q.to, &q.tz)?;
                json!({"ok": true, "from": f, "to": t})
            }
            op => return Err(Error::msg(format!("unknown op {op:?}"))),
        })
    })();
    res.unwrap_or_else(err)
}
