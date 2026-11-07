//! The event log (Go: log.go). Segment file: header, then frames [len u32][crc32c u32][payload].
//! A sealed segment ends with a seal record. Names are <seq>-<baseLSN>.seg[.zst]; seq has no gaps.

use crate::error::{Error, Result};
use crate::event::*;
use crate::fs::{failpoint, failpoints_on, join, write_file_atomic, File, Fs, FsRef};
use crate::part::{crc, zstd_compress};
use parking_lot::Mutex;
use std::sync::mpsc::{sync_channel, Receiver, SyncSender, TryRecvError};
use std::sync::Arc;

pub const SEG_MAGIC: &[u8; 8] = b"HMBLLOG1";
pub const SEG_VERSION: u32 = 1;
pub const SEG_HEADER_SIZE: usize = 8 + 4 + 8 + 8 + 4;

pub fn seg_header(seq: u64, base: u64) -> Vec<u8> {
    let mut b = vec![0u8; SEG_HEADER_SIZE];
    b[..8].copy_from_slice(SEG_MAGIC);
    b[8..12].copy_from_slice(&SEG_VERSION.to_le_bytes());
    b[12..20].copy_from_slice(&seq.to_le_bytes());
    b[20..28].copy_from_slice(&base.to_le_bytes());
    let c = crc(&b[..28]);
    b[28..32].copy_from_slice(&c.to_le_bytes());
    b
}

pub fn parse_seg_header(b: &[u8]) -> std::result::Result<(u64, u64), String> {
    if b.len() < SEG_HEADER_SIZE || &b[..8] != SEG_MAGIC || u32::from_le_bytes(b[28..32].try_into().unwrap()) != crc(&b[..28]) {
        return Err("bad segment header".into());
    }
    let v = u32::from_le_bytes(b[8..12].try_into().unwrap());
    if v != SEG_VERSION {
        return Err(format!("unsupported log version {v}"));
    }
    Ok((u64::from_le_bytes(b[12..20].try_into().unwrap()), u64::from_le_bytes(b[20..28].try_into().unwrap())))
}

pub fn append_frame(dst: &mut Vec<u8>, payload: &[u8]) {
    dst.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    dst.extend_from_slice(&crc(payload).to_le_bytes());
    dst.extend_from_slice(payload);
}

/// The minimal record a routing pass needs (Go: peekRecord): kind, LSN, and for events the site
/// bytes and the timestamp; tombstones in full.
#[derive(Default, Clone)]
pub struct Peek<'a> {
    pub kind: u8,
    pub lsn: u64,
    pub site: &'a [u8],
    pub ts: i64,
    pub tomb: Option<Tombstone>,
}

pub fn peek_record(p: &[u8]) -> Result<Peek<'_>> {
    use crate::varint::*;
    let bad = || Error::msg("malformed record");
    if p.len() < 2 {
        return Err(bad());
    }
    let mut r = Peek { kind: p[0], ..Default::default() };
    let b = &p[1..];
    let (lsn, k) = uvarint(b);
    if k <= 0 {
        return Err(bad());
    }
    r.lsn = lsn;
    let b = &b[k as usize..];
    match r.kind {
        KIND_SEAL => {
            if !b.is_empty() {
                return Err(bad());
            }
        }
        KIND_MARK => {
            decode_record(p)?;
        }
        KIND_TOMB => {
            r.tomb = Some(decode_record(p)?.tomb);
        }
        KIND_EVENT => {
            let (n, k) = uvarint(b);
            if k <= 0 || n > (b.len() - k as usize) as u64 {
                return Err(bad());
            }
            let k = k as usize;
            r.site = &b[k..k + n as usize];
            let b = &b[k + n as usize..];
            if b.len() < 2 {
                return Err(bad());
            }
            let (ts, k) = varint(&b[1..]);
            if k <= 0 || !(MIN_TS..MAX_TS).contains(&ts) {
                return Err(bad());
            }
            r.ts = ts;
        }
        _ => return Err(bad()),
    }
    Ok(r)
}

/// Walks frames: calls f for each valid frame (full record or peek) and returns the byte length of
/// the valid prefix. Stops at the first invalid frame; never panics. f returning Err stops it.
pub fn walk_frames<'a, R>(body: &'a [u8], decode: impl Fn(&'a [u8]) -> Result<R>, lsn_of: impl Fn(&R) -> u64, mut f: impl FnMut(R, &'a [u8]) -> Result<()>) -> (usize, Result<()>) {
    let mut off = 0usize;
    let mut last = 0u64;
    let mut first = true;
    loop {
        if body.len() - off < 8 {
            return (off, Ok(()));
        }
        let n = u32::from_le_bytes(body[off..off + 4].try_into().unwrap());
        let c = u32::from_le_bytes(body[off + 4..off + 8].try_into().unwrap());
        if n == 0 || n > MAX_FRAME || n as u64 > (body.len() - off - 8) as u64 {
            return (off, Ok(()));
        }
        let p = &body[off + 8..off + 8 + n as usize];
        if crc(p) != c {
            return (off, Ok(()));
        }
        let Ok(r) = decode(p) else { return (off, Ok(())) };
        let lsn = lsn_of(&r);
        if !first && lsn <= last {
            return (off, Ok(()));
        }
        first = false;
        last = lsn;
        if let Err(e) = f(r, p) {
            return (off, Err(e));
        }
        off += 8 + n as usize;
    }
}

/// Go's scanFrames: full records.
pub fn scan_frames(body: &[u8], mut f: impl FnMut(Record) -> Result<()>) -> (usize, Result<()>) {
    walk_frames(body, decode_record, |r: &Record| r.lsn, |r, _| f(r))
}

#[derive(Clone, Debug)]
pub struct SegInfo {
    pub seq: u64,
    pub base: u64,
    pub name: String,
    pub zst: bool,
}

pub fn seg_name(seq: u64, base: u64) -> String {
    format!("{seq:010}-{base:020}.seg")
}

/// Matches ^(\d{10})-(\d{20})\.seg(\.zst)?$
fn parse_seg_name(n: &str) -> Option<(u64, u64, bool)> {
    let b = n.as_bytes();
    let zst = n.ends_with(".seg.zst");
    let core = if zst { &b[..b.len() - 4] } else { b };
    if core.len() != 10 + 1 + 20 + 4 || &core[31..] != b".seg" || core[10] != b'-' {
        return None;
    }
    if !core[..10].iter().all(u8::is_ascii_digit) || !core[11..31].iter().all(u8::is_ascii_digit) {
        return None;
    }
    let seq = std::str::from_utf8(&core[..10]).ok()?.parse::<u64>().ok()?;
    let base = std::str::from_utf8(&core[11..31]).ok()?.parse::<u64>();
    // Go's ParseUint ignores the error: a 20-digit overflow parses as max uint64.
    let base = base.unwrap_or(u64::MAX);
    Some((seq, base, zst))
}

pub fn list_segments(fs: &dyn Fs, dir: &str) -> Result<Vec<SegInfo>> {
    let names = fs.read_dir(dir)?;
    let mut by_seq: std::collections::BTreeMap<u64, SegInfo> = Default::default();
    for n in names {
        if let Some((seq, base, zst)) = parse_seg_name(&n) {
            // names are sorted, so a complete .zst twin wins over its raw file
            by_seq.insert(seq, SegInfo { seq, base, name: n, zst });
        }
    }
    let out: Vec<SegInfo> = by_seq.into_values().collect();
    for i in 1..out.len() {
        if out[i].seq != out[i - 1].seq + 1 {
            return Err(Error::corrupt(format!("segment {} is missing", out[i - 1].seq + 1)));
        }
    }
    Ok(out)
}

pub fn zstd_decode_all(data: &[u8]) -> std::result::Result<Vec<u8>, String> {
    #[cfg(feature = "ruzstd")]
    {
        use std::io::Read;
        let mut out = vec![];
        ruzstd::decoding::StreamingDecoder::new(data).map_err(|e| e.to_string())?.read_to_end(&mut out).map_err(|e| e.to_string())?;
        return Ok(out);
    }
    #[cfg(not(feature = "ruzstd"))]
    zstd::stream::decode_all(data).map_err(|e| e.to_string())
}

pub fn read_segment(fs: &dyn Fs, dir: &str, s: &SegInfo) -> Result<Vec<u8>> {
    let data = fs.read_file(&join(dir, &s.name))?;
    if s.zst {
        return zstd_decode_all(&data).map_err(|e| Error::corrupt(format!("segment {}: {e}", s.name)));
    }
    Ok(data)
}

pub struct AppendReq {
    pub events: Vec<Event>,
    pub tomb: Option<Tombstone>,
    pub rotate: bool,
    pub lsn: u64,
    pub done: Option<SyncSender<Result<()>>>,
}

pub type OnDurable = Box<dyn Fn(&[AppendReq], u64) + Send>;

enum Msg {
    Req(AppendReq),
    Stop,
}

/// State shared between the store and the writer thread.
#[derive(Default)]
pub struct WalShared {
    failed: Mutex<Option<Error>>,
    pub torn_bytes: Mutex<(i64, i64)>,
}

impl WalShared {
    pub fn fail(&self, e: Error) {
        let mut f = self.failed.lock();
        if f.is_none() {
            *f = Some(e);
        }
    }
    pub fn err(&self) -> Option<Error> {
        self.failed.lock().clone()
    }
}

/// The append side of the log. Owned by the writer thread once started.
pub struct Wal {
    fs: FsRef,
    dir: String,
    seg_size: i64,
    buf: Vec<u8>,
    active: Option<Box<dyn File>>,
    pub seq: u64,
    size: i64,
    pub next: u64,
    synced: u64,
    marked: u64,
    pub shared: Arc<WalShared>,
}

/// A running writer.
pub struct WalHandle {
    tx: SyncSender<Msg>,
    thread: Mutex<Option<std::thread::JoinHandle<()>>>,
    pub shared: Arc<WalShared>,
}

/// Validates the log, truncates a torn tail of the last segment only, replays records with
/// LSN > after into f, and returns the WAL positioned for appending.
pub fn recover_log(fs: FsRef, dir: &str, after: u64, seg_size: i64, mut f: impl FnMut(Record) -> Result<()>) -> Result<Wal> {
    fs.mkdir_all(dir)?;
    let names = fs.read_dir(dir)?;
    let have: std::collections::HashSet<&String> = names.iter().collect();
    for n in &names {
        // A raw segment whose .zst twin is complete: the crash hit between rename and remove.
        if n.ends_with(".tmp") || have.contains(&format!("{n}.zst")) {
            fs.remove(&join(dir, n))?;
        }
    }
    let mut segs = list_segments(&*fs, dir)?;
    let shared = Arc::new(WalShared::default());
    let mut w = Wal { fs: fs.clone(), dir: dir.to_string(), seg_size, buf: vec![], active: None, seq: 1, size: 0, next: after + 1, synced: 0, marked: 0, shared };
    let mut last_lsn = 0u64;
    let mut sealed = true;
    let mut last_seg: Option<SegInfo> = None;
    let mut last_body_len = 0usize;
    let nsegs = segs.len();
    let mut i = 0;
    while i < segs.len() {
        let s = segs[i].clone();
        let is_last = i == nsegs - 1;
        if !is_last && segs[i + 1].base <= after + 1 {
            i += 1;
            continue;
        }
        let data = read_segment(&*fs, dir, &s)?;
        let (seq, base) = match parse_seg_header(&data) {
            Ok(x) => x,
            Err(herr) => {
                if is_last && data.len() <= SEG_HEADER_SIZE {
                    // Crash while creating the segment: nothing in it was acknowledged.
                    fs.remove(&join(dir, &s.name))?;
                    segs.truncate(i);
                    if i > 0 {
                        let prev = segs[i - 1].clone();
                        let body = read_segment(&*fs, dir, &prev)?;
                        let mut seal = false;
                        let mut maxl = 0u64;
                        let (n, _) = scan_frames(body.get(SEG_HEADER_SIZE..).unwrap_or(&[]), |r| {
                            maxl = r.lsn;
                            seal = r.kind == KIND_SEAL;
                            Ok(())
                        });
                        if !seal || n != body.len() - SEG_HEADER_SIZE {
                            return Err(Error::corrupt(format!("segment {} not sealed", prev.name)));
                        }
                        last_lsn = maxl;
                        sealed = true;
                        last_seg = Some(prev);
                        last_body_len = 0;
                    } else {
                        last_lsn = 0;
                        sealed = true;
                    }
                    break;
                }
                return Err(Error::corrupt(format!("segment {}: {herr}", s.name)));
            }
        };
        if seq != s.seq || base != s.base {
            return Err(Error::corrupt(format!("segment {}: header says seq={seq} base={base}", s.name)));
        }
        let body = &data[SEG_HEADER_SIZE..];
        sealed = false;
        let mut maxl = base.wrapping_sub(1);
        let (n, ferr) = scan_frames(body, |r| {
            if r.lsn < base {
                return Err(Error::corrupt(format!("segment {}: lsn {} below base {base}", s.name, r.lsn)));
            }
            maxl = r.lsn;
            if r.kind == KIND_SEAL {
                sealed = true;
            } else if r.lsn > after {
                return f(r);
            }
            Ok(())
        });
        ferr?;
        if n != body.len() && !is_last {
            return Err(Error::corrupt(format!("segment {}: bad frame at offset {} in a sealed segment", s.name, n + SEG_HEADER_SIZE)));
        }
        if !is_last && !sealed {
            return Err(Error::corrupt(format!("segment {} is not sealed but is not the last", s.name)));
        }
        last_lsn = maxl;
        last_seg = Some(s.clone());
        last_body_len = SEG_HEADER_SIZE + n;
        if is_last && n != body.len() {
            if s.zst || sealed {
                return Err(Error::corrupt(format!("segment {}: trailing garbage after a seal or in a compressed segment", s.name)));
            }
            // Decide before touching anything: a refusal must leave the log as it found it.
            let (proof, valid) = inspect_tail(&body[n..], maxl);
            if proof {
                return Err(Error::corrupt(format!("segment {}: bad frame at offset {}, and later frames show it was acknowledged", s.name, n + SEG_HEADER_SIZE)));
            }
            if maxl < after {
                return Err(Error::corrupt(format!("segment {}: bad frame at offset {}, below the manifest watermark {after}", s.name, n + SEG_HEADER_SIZE)));
            }
            *w.shared.torn_bytes.lock() = ((body.len() - n) as i64, valid as i64);
            let torn = join(dir, &format!("{}.torn-{}", s.name, SEG_HEADER_SIZE + n));
            write_file_atomic(&*fs, &torn, &body[n..], "torn")?;
            let mut fh = fs.open_append(&join(dir, &s.name))?;
            fh.truncate((SEG_HEADER_SIZE + n) as u64)?;
            fh.sync()?;
        }
        i += 1;
    }
    if last_lsn < after {
        return Err(Error::corrupt(format!("manifest watermark {after} is beyond the log end {last_lsn}")));
    }
    w.next = last_lsn + 1;
    if segs.is_empty() {
        w.seq = 1;
        w.create_segment()?;
    } else if sealed {
        w.seq = last_seg.as_ref().unwrap().seq + 1;
        w.create_segment()?;
    } else {
        let ls = last_seg.unwrap();
        let mut fh = fs.open_append(&join(dir, &ls.name))?;
        // What recovery read may be in the page cache only; marks must not claim it before this.
        fh.sync()?;
        w.active = Some(fh);
        w.seq = ls.seq;
        w.size = last_body_len as i64;
    }
    w.synced = last_lsn;
    w.marked = last_lsn;
    Ok(w)
}

/// Looks at the bytes after the last good frame of the active segment: a mark claiming a durable LSN
/// above lastGood proves the damage hit acknowledged data. Returns that proof and the valid frames.
pub fn inspect_tail(tail: &[u8], last_good: u64) -> (bool, usize) {
    let mut valid = 0;
    let mut off = 0usize;
    while off + 8 <= tail.len() {
        let n = u32::from_le_bytes(tail[off..off + 4].try_into().unwrap());
        if n >= 2 && n <= MAX_FRAME && n as u64 <= (tail.len() - off - 8) as u64 {
            let p = &tail[off + 8..off + 8 + n as usize];
            if crc(p) == u32::from_le_bytes(tail[off + 4..off + 8].try_into().unwrap()) {
                if let Ok(r) = decode_record(p) {
                    if r.lsn > last_good {
                        valid += 1;
                        if r.kind == KIND_MARK && r.durable > last_good {
                            return (true, valid);
                        }
                        off += 8 + n as usize;
                        continue;
                    }
                }
            }
        }
        off += 1;
    }
    (false, valid)
}

const MAX_BATCH_BYTES: usize = 8 << 20;

impl Wal {
    fn create_segment(&mut self) -> Result<()> {
        let path = join(&self.dir, &seg_name(self.seq, self.next));
        let mut f = self.fs.create(&path)?;
        let h = seg_header(self.seq, self.next);
        failpoint("seg-create-before-header");
        f.write(&h)?;
        f.sync()?;
        failpoint("seg-create-before-dirsync");
        self.fs.sync_dir(&self.dir)?;
        self.active = Some(f);
        self.size = h.len() as i64;
        Ok(())
    }

    /// Starts the writer thread.
    pub fn start(self, on_durable: OnDurable) -> WalHandle {
        let (tx, rx) = sync_channel::<Msg>(1024);
        let shared = self.shared.clone();
        let th = std::thread::Builder::new().name("hstore-wal".into()).spawn(move || self.run(rx, on_durable)).unwrap();
        WalHandle { tx, thread: Mutex::new(Some(th)), shared }
    }

    fn run(mut self, rx: Receiver<Msg>, on_durable: OnDurable) {
        let _ = MAX_BATCH_BYTES;
        let mut batch: Vec<AppendReq> = Vec::new();
        loop {
            batch.clear();
            let mut stop = false;
            match rx.recv() {
                Ok(Msg::Req(r)) => batch.push(r),
                Ok(Msg::Stop) | Err(_) => stop = true,
            }
            if stop {
                // Answer whatever is still queued.
                while let Ok(m) = rx.try_recv() {
                    if let Msg::Req(r) = m {
                        if let Some(d) = r.done {
                            let _ = d.send(Err(Error::msg("store closed")));
                        }
                    }
                }
                self.close();
                return;
            }
            let mut stop_after = false;
            while batch.len() < 4096 {
                match rx.try_recv() {
                    Ok(Msg::Req(r)) => batch.push(r),
                    Ok(Msg::Stop) => {
                        stop_after = true;
                        break;
                    }
                    Err(TryRecvError::Empty) | Err(TryRecvError::Disconnected) => break,
                }
            }
            let mut err = self.shared.err();
            if err.is_none() {
                if let Err(e) = self.commit(&mut batch, &on_durable) {
                    // fsync failure leaves the page cache state unknown (fsyncgate): stop for good.
                    self.shared.fail(e.clone());
                    err = Some(e);
                }
            }
            for r in batch.iter_mut() {
                if let Some(d) = r.done.take() {
                    let _ = d.send(match &err {
                        Some(e) => Err(e.clone()),
                        None => Ok(()),
                    });
                }
            }
            if stop_after {
                while let Ok(m) = rx.try_recv() {
                    if let Msg::Req(r) = m {
                        if let Some(d) = r.done {
                            let _ = d.send(Err(Error::msg("store closed")));
                        }
                    }
                }
                self.close();
                return;
            }
        }
    }

    /// Writes, fsyncs, publishes and only then lets the callers acknowledge.
    fn commit(&mut self, batch: &mut [AppendReq], on_durable: &OnDurable) -> Result<()> {
        if self.size >= self.seg_size {
            self.rotate()?;
        }
        let mut b = std::mem::take(&mut self.buf);
        b.clear();
        let mut payload = Vec::new();
        let mut lsn = self.next;
        let mut rotate = false;
        if batch.iter().any(|r| r.tomb.is_some() || !r.events.is_empty()) {
            payload.clear();
            append_mark(&mut payload, lsn, self.synced);
            append_frame(&mut b, &payload);
            self.marked = self.synced;
            lsn += 1;
        }
        for r in batch.iter_mut() {
            r.lsn = lsn;
            rotate = rotate || r.rotate;
            if let Some(t) = r.tomb.as_mut() {
                t.lsn = lsn;
                payload.clear();
                append_tomb(&mut payload, lsn, t);
                append_frame(&mut b, &payload);
                lsn += 1;
                continue;
            }
            for e in &r.events {
                payload.clear();
                append_event(&mut payload, lsn, e);
                append_frame(&mut b, &payload);
                lsn += 1;
            }
        }
        if b.is_empty() {
            self.buf = b;
            if rotate {
                return self.rotate();
            }
            return Ok(());
        }
        failpoint("wal-before-write");
        let active = self.active.as_mut().unwrap();
        if b.len() > 4096 && failpoints_on() {
            // Tear the write now and then under the crash worker.
            let cut = b.len() / 2;
            active.write(&b[..cut])?;
            failpoint("wal-mid-write");
            active.write(&b[cut..])?;
        } else {
            active.write(&b)?;
        }
        failpoint("wal-before-fsync");
        active.sync()?;
        failpoint("wal-after-fsync");
        self.size += b.len() as i64;
        self.next = lsn;
        self.synced = lsn - 1;
        self.buf = b;
        on_durable(batch, lsn - 1);
        if rotate {
            return self.rotate();
        }
        Ok(())
    }

    fn rotate(&mut self) -> Result<()> {
        let mut payload = Vec::new();
        append_seal(&mut payload, self.next);
        let mut frame = Vec::new();
        append_frame(&mut frame, &payload);
        let a = self.active.as_mut().unwrap();
        a.write(&frame)?;
        a.sync()?;
        failpoint("wal-rotate-after-seal");
        self.active = None;
        self.next += 1;
        self.seq += 1;
        self.create_segment()
    }

    fn close(&mut self) {
        let Some(mut a) = self.active.take() else { return };
        // A last mark, so that a clean shutdown also protects the final batch.
        if self.shared.err().is_none() && self.marked < self.synced {
            let mut p = Vec::new();
            append_mark(&mut p, self.next, self.synced);
            let mut frame = Vec::new();
            append_frame(&mut frame, &p);
            if a.write(&frame).is_ok() {
                let _ = a.sync();
            }
        }
    }
}

impl WalHandle {
    pub fn err(&self) -> Option<Error> {
        self.shared.err()
    }
    pub fn fail(&self, e: Error) {
        self.shared.fail(e)
    }
    /// Submits a request and waits for its acknowledgement.
    pub fn submit(&self, mut r: AppendReq) -> Result<()> {
        if let Some(e) = self.err() {
            return Err(e);
        }
        let (tx, rx) = sync_channel(1);
        r.done = Some(tx);
        self.tx.send(Msg::Req(r)).map_err(|_| Error::msg("store closed"))?;
        rx.recv().map_err(|_| Error::msg("store closed"))?
    }
    pub fn close(&self) {
        let th = self.thread.lock().take();
        if let Some(th) = th {
            let _ = self.tx.send(Msg::Stop);
            let _ = th.join();
        }
    }
}

/// zstd-compresses sealed segments. The compressed file holds the same bytes; rename is atomic,
/// then the raw twin goes.
pub fn compress_sealed(fs: &dyn Fs, dir: &str, active_seq: u64) -> Result<()> {
    let segs = list_segments(fs, dir)?;
    for s in segs {
        if s.zst || s.seq >= active_seq {
            continue;
        }
        let data = read_segment(fs, dir, &s)?;
        let mut out = zstd_compress(&data);
        append_seg_trailer(&mut out);
        let path = join(dir, &s.name);
        write_file_atomic(fs, &format!("{path}.zst"), &out, "seg-compress")?;
        failpoint("seg-compress-before-remove");
        fs.remove(&path)?;
    }
    fs.sync_dir(dir)
}

pub const SEG_TRAILER_SIZE: usize = 16;
pub const SEG_TRAILER_MAGIC: u32 = 0x184D2A5E;
pub const SEG_TRAILER_TAG: &[u8; 4] = b"HCRC";

/// A zstd skippable frame holding the CRC-32C of everything before it.
pub fn append_seg_trailer(b: &mut Vec<u8>) {
    let c = crc(b);
    b.extend_from_slice(&SEG_TRAILER_MAGIC.to_le_bytes());
    b.extend_from_slice(&8u32.to_le_bytes());
    b.extend_from_slice(SEG_TRAILER_TAG);
    b.extend_from_slice(&c.to_le_bytes());
}

/// Checks one sealed segment.
pub fn scrub_sealed(fs: &dyn Fs, dir: &str, s: &SegInfo) -> Result<()> {
    if s.zst {
        match scrub_trailer(fs, &join(dir, &s.name)) {
            Ok(true) => return Ok(()),
            Ok(false) => {}
            Err(e) => return Err(e.ctx(format!("segment {}", s.name))),
        }
    }
    let data = read_segment(fs, dir, s).map_err(|e| if e.is_not_found() { e } else { Error::corrupt(format!("segment {}: {e}", s.name)) })?;
    parse_seg_header(&data).map_err(|e| Error::corrupt(format!("segment {}: {e}", s.name)))?;
    let mut sealed = false;
    let body = &data[SEG_HEADER_SIZE..];
    let (n, _) = scan_frames(body, |r| {
        sealed = sealed || r.kind == KIND_SEAL;
        Ok(())
    });
    if n != body.len() || !sealed {
        return Err(Error::corrupt(format!("segment {}: bad frame at offset {}", s.name, n + SEG_HEADER_SIZE)));
    }
    Ok(())
}

/// false if the file has no trailer, Corrupt if the checksum differs.
pub fn scrub_trailer(fs: &dyn Fs, path: &str) -> Result<bool> {
    let f = fs.open(path)?;
    let size = f.size()?;
    if size < SEG_TRAILER_SIZE as u64 {
        return Ok(false);
    }
    let mut tr = [0u8; SEG_TRAILER_SIZE];
    f.read_at(&mut tr, size - SEG_TRAILER_SIZE as u64)?;
    if u32::from_le_bytes(tr[0..4].try_into().unwrap()) != SEG_TRAILER_MAGIC || u32::from_le_bytes(tr[4..8].try_into().unwrap()) != 8 || &tr[8..12] != SEG_TRAILER_TAG {
        return Ok(false);
    }
    let mut b = vec![0u8; 1 << 20];
    let mut c = 0u32;
    let end = size - SEG_TRAILER_SIZE as u64;
    let mut off = 0u64;
    while off < end {
        let n = (b.len() as u64).min(end - off) as usize;
        f.read_at(&mut b[..n], off)?;
        c = crc32c::crc32c_append(c, &b[..n]);
        off += n as u64;
    }
    if c != u32::from_le_bytes(tr[12..16].try_into().unwrap()) {
        return Err(Error::corrupt("checksum mismatch"));
    }
    Ok(true)
}

/// Walks every record of the log with LSN <= up_to, verifying all checksums. A bad frame in a sealed
/// segment is an error; in the last one it ends the scan.
pub fn scan_log(fs: &dyn Fs, dir: &str, up_to: u64, mut f: impl FnMut(Record) -> Result<()>) -> Result<()> {
    scan_segments(fs, dir, up_to, |body, sealed| {
        walk_frames(body, decode_record, |r: &Record| r.lsn, |r, _| {
            if r.lsn > up_to {
                return Err(Error::Msg(STOP.into()));
            }
            if r.kind == KIND_SEAL {
                *sealed = true;
                return Ok(());
            }
            f(r)
        })
    })
}

/// scan_log for the routing pass: records are only peeked at; the frame is valid in the callback.
pub fn scan_log_frames(fs: &dyn Fs, dir: &str, up_to: u64, mut f: impl FnMut(&Peek, &[u8]) -> Result<()>) -> Result<()> {
    scan_segments(fs, dir, up_to, |body, sealed| {
        walk_frames(body, peek_record, |r: &Peek| r.lsn, |r, p| {
            if r.lsn > up_to {
                return Err(Error::Msg(STOP.into()));
            }
            if r.kind == KIND_SEAL {
                *sealed = true;
                return Ok(());
            }
            f(&r, p)
        })
    })
}

const STOP: &str = "\u{0}stop";

fn scan_segments(fs: &dyn Fs, dir: &str, _up_to: u64, mut walk: impl FnMut(&[u8], &mut bool) -> (usize, Result<()>)) -> Result<()> {
    let segs = list_segments(fs, dir)?;
    for (i, s) in segs.iter().enumerate() {
        let data = read_segment(fs, dir, s)?;
        let is_last = i == segs.len() - 1;
        let (seq, base) = match parse_seg_header(&data) {
            Ok(x) => x,
            Err(herr) => {
                if is_last && data.len() <= SEG_HEADER_SIZE {
                    return Ok(());
                }
                return Err(Error::corrupt(format!("segment {}: {herr}", s.name)));
            }
        };
        if seq != s.seq || base != s.base {
            return Err(Error::corrupt(format!("segment {}: header mismatch", s.name)));
        }
        let body = &data[SEG_HEADER_SIZE..];
        let mut sealed = false;
        let (n, ferr) = walk(body, &mut sealed);
        match ferr {
            Err(Error::Msg(m)) if m == STOP => return Ok(()),
            Err(e) => return Err(e),
            Ok(()) => {}
        }
        if !is_last && (n != body.len() || !sealed) {
            return Err(Error::corrupt(format!("segment {}: bad frame at offset {}", s.name, n + SEG_HEADER_SIZE)));
        }
    }
    Ok(())
}

/// Rewrites a sealed segment without the events dead() reports.
pub fn gc_segment(fs: &dyn Fs, dir: &str, s: &SegInfo, dead: impl Fn(&Record) -> bool) -> Result<()> {
    let data = read_segment(fs, dir, s)?;
    parse_seg_header(&data).map_err(|e| Error::corrupt(format!("segment {}: {e}", s.name)))?;
    let mut out = Vec::with_capacity(data.len());
    out.extend_from_slice(&data[..SEG_HEADER_SIZE]);
    let body = &data[SEG_HEADER_SIZE..];
    let mut off = 0usize;
    let mut removed = 0;
    let (n, err) = scan_frames(body, |r| {
        let fl = 8 + u32::from_le_bytes(body[off..off + 4].try_into().unwrap()) as usize;
        if dead(&r) {
            removed += 1;
        } else {
            out.extend_from_slice(&body[off..off + fl]);
        }
        off += fl;
        Ok(())
    });
    err?;
    if n != body.len() {
        return Err(Error::corrupt(format!("segment {}: bad frame", s.name)));
    }
    if removed == 0 {
        return Ok(());
    }
    let path = join(dir, &s.name);
    if s.zst {
        let mut c = zstd_compress(&out);
        append_seg_trailer(&mut c);
        out = c;
    }
    write_file_atomic(fs, &path, &out, "log-gc")
}
