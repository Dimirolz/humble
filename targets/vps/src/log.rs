//! The append-only log of one site: what came in and is not in the manifest's files yet.
//!
//! log/<first id>.log = a header line, then frames: u32 length, u32 CRC-32, then (the length covers this part)
//! u64 id, u64 id of the first record of the same write, u8 kind, u32 count, data. Ids grow by one across files. One write and
//! one fsync per batch, so a crash can only damage the records of the last batch, and nobody was told those are safe.
//! On start the log is cut at the first bad record of the last file. Damage before that point is an error: a record
//! of a later batch behind the bad one proves that the bad one had been safely on the disk.
use crate::files;
use hbapp::store::Rec;
use std::fs::{self, File, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};

const HEAD: &[u8] = b"humble-log 1\n";
const FIXED: usize = 21;

pub struct Log {
    dir: PathBuf,
    path: PathBuf,
    file: File,
    /// the first id of the current file
    first: i64,
    /// bytes of the current file known to be good
    pub len: u64,
    pub last_id: i64,
}

fn frame(o: &mut Vec<u8>, batch: i64, r: &Rec) {
    let at = o.len();
    o.extend_from_slice(&((FIXED + r.data.len()) as u32).to_le_bytes());
    o.extend_from_slice(&[0; 4]);
    o.extend_from_slice(&r.id.to_le_bytes());
    o.extend_from_slice(&batch.to_le_bytes());
    o.push(r.kind);
    o.extend_from_slice(&r.n.to_le_bytes());
    o.extend_from_slice(&r.data);
    let c = hbapp::crc32(&o[at + 8..]);
    o[at + 4..at + 8].copy_from_slice(&c.to_le_bytes());
}
/// the frame at the start of b: (record, id of its batch, bytes used)
fn read_frame(b: &[u8]) -> Option<(Rec, i64, usize)> {
    let n = u32::from_le_bytes(b.get(..4)?.try_into().ok()?) as usize;
    let body = b.get(8..8usize.checked_add(n)?).filter(|_| n >= FIXED)?;
    if hbapp::crc32(body) != u32::from_le_bytes(b[4..8].try_into().ok()?) {
        return None;
    }
    let num = |i: usize| i64::from_le_bytes(body[i..i + 8].try_into().unwrap());
    Some((Rec { id: num(0), kind: body[16], n: u32::from_le_bytes(body[17..21].try_into().unwrap()), data: body[FIXED..].to_vec() }, num(8), 8 + n))
}
/// (records, bytes that are good) of one file's content; ids must go on from `next`
pub fn read(b: &[u8], mut next: i64) -> (Vec<Rec>, usize) {
    let mut out = Vec::new();
    if !b.starts_with(HEAD) {
        return (out, 0);
    }
    let mut p = HEAD.len();
    while let Some((r, _, n)) = read_frame(&b[p..]).filter(|x| x.0.id == next) {
        out.push(r);
        next += 1;
        p += n;
    }
    (out, p)
}

fn name(first: i64) -> String {
    format!("{first:020}.log")
}
/// the log files of a site, oldest first: (first id, path)
pub fn list(dir: &Path) -> io::Result<Vec<(i64, PathBuf)>> {
    let mut v = Vec::new();
    for e in fs::read_dir(dir)? {
        let p = e?.path();
        let n = p.file_name().and_then(|n| n.to_str()).and_then(|n| n.strip_suffix(".log")).and_then(|n| n.parse().ok());
        v.extend(n.map(|n| (n, p)));
    }
    v.sort();
    Ok(v)
}
fn start_file(dir: &Path, first: i64) -> io::Result<(PathBuf, File)> {
    let path = dir.join(name(first));
    files::replace(&path, HEAD)?;
    let f = OpenOptions::new().append(true).read(true).open(&path)?;
    Ok((path, f))
}

impl Log {
    pub fn create(dir: &Path, first: i64) -> io::Result<Log> {
        let (path, file) = start_file(dir, first)?;
        Ok(Log { dir: dir.into(), path, file, first, len: HEAD.len() as u64, last_id: first - 1 })
    }

    /// Opens the log and returns the records after `done` (the manifest's position). `accept`: go on after damage
    /// that lost safely stored records, keeping the damaged bytes aside.
    pub fn open(dir: &Path, done: i64, accept: bool) -> Result<(Log, Vec<Rec>), String> {
        let err = |p: &Path, e: io::Error| format!("{}: {e}", p.display());
        let fs_ = list(dir).map_err(|e| err(dir, e))?;
        let Some((first, _)) = fs_.first() else { return Err(format!("{}: the log is missing (the manifest expects one). Restore a backup.", dir.display())) };
        if *first > done + 1 {
            return Err(format!("{}: events {}..{} are missing: the oldest log file starts at {first}. Restore a backup.", dir.display(), done + 1, first - 1));
        }
        let (mut out, mut next, mut cur) = (Vec::new(), *first, None);
        for (i, (id, path)) in fs_.iter().enumerate() {
            let last = i + 1 == fs_.len();
            if *id != next {
                return Err(format!("{}: starts at {id}, but the log before it ends at {}. Restore a backup.", path.display(), next - 1));
            }
            let b = fs::read(path).map_err(|e| err(path, e))?;
            let (recs, good) = read(&b, next);
            if good < b.len() {
                let later = (good + 1..b.len()).any(|p| read_frame(&b[p..]).is_some_and(|x| x.1 > next + recs.len() as i64 && x.0.id >= x.1));
                let lost = !last || later || good < HEAD.len();
                if lost && !accept {
                    return Err(format!(
                        "{}: damaged at byte {good}: stored events after {} cannot be read. Restore a backup, or start once with --accept-damage to go on without them (the damaged part is kept beside the log).",
                        path.display(), next + recs.len() as i64 - 1
                    ));
                }
                let aside = path.with_extension(format!("cut-{}", crate::time::now_us()));
                fs::write(&aside, &b[good..]).map_err(|e| err(&aside, e))?;
                eprintln!("{}: cut {} bytes after record {} ({}); kept in {}", path.display(), b.len() - good, next + recs.len() as i64 - 1,
                    if lost { "DAMAGED, stored events are lost" } else { "an unfinished write" }, aside.display());
            }
            next += recs.len() as i64;
            out.extend(recs.into_iter().filter(|r| r.id > done));
            if last || good < b.len() {
                if good < HEAD.len() {
                    files::replace(path, HEAD).map_err(|e| err(path, e))?;
                }
                let good = good.max(HEAD.len()) as u64;
                let f = OpenOptions::new().append(true).read(true).open(path).map_err(|e| err(path, e))?;
                if f.metadata().map_err(|e| err(path, e))?.len() > good {
                    files::truncate(&f, path, good).and_then(|_| files::sync(&f, path)).map_err(|e| err(path, e))?;
                }
                cur = Some((path.clone(), f, good, *id));
                if !last {
                    // accepted damage: what follows a hole cannot be placed, it is set aside too
                    for (_, p) in &fs_[i + 1..] {
                        let a = p.with_extension("cut");
                        fs::rename(p, &a).map_err(|e| err(p, e))?;
                        eprintln!("{}: set aside as {}", p.display(), a.display());
                    }
                    break;
                }
            }
        }
        let (path, file, len, first) = cur.unwrap();
        if next - 1 < done && !accept {
            return Err(format!("{}: the newest log file is missing (the log ends at {}, the manifest is at {done}). Restore a backup, or start once with --accept-damage.", dir.display(), next - 1));
        }
        let last_id = (next - 1).max(done);
        let mut log = Log { dir: dir.into(), path, file, first, len, last_id };
        if next - 1 < done {
            // accepted damage before the manifest's position: a new file goes on after it
            log.rotate_at(done + 1).map_err(|e| err(dir, e))?;
        }
        Ok((log, out))
    }

    /// Appends one batch, giving the records their ids, and makes it durable. On an error nothing of it stays.
    pub fn append(&mut self, recs: &mut [Rec]) -> io::Result<()> {
        let (batch, mut o) = (self.last_id + 1, Vec::new());
        for (i, r) in recs.iter_mut().enumerate() {
            r.id = batch + i as i64;
            frame(&mut o, batch, r);
        }
        if let Err(e) = files::write(&mut self.file, &self.path, &o).and_then(|_| files::sync(&self.file, &self.path)) {
            // a half-written batch must not sit in front of the next one
            if files::truncate(&self.file, &self.path, self.len).and_then(|_| self.file.sync_all()).is_err() {
                eprintln!("{}: cannot write and cannot cut back ({e}); stopping, the next start repairs the log", self.path.display());
                std::process::exit(1);
            }
            return Err(e);
        }
        self.len += o.len() as u64;
        self.last_id += recs.len() as i64;
        Ok(())
    }
    /// Before a manifest that covers the log up to `pos`: starts a new file, unless the current one starts after it.
    pub fn rotate_after(&mut self, pos: i64) -> io::Result<()> {
        if self.first <= pos && self.len > HEAD.len() as u64 {
            self.rotate_at(self.last_id + 1)?;
        }
        Ok(())
    }
    fn rotate_at(&mut self, first: i64) -> io::Result<()> {
        (self.path, self.file) = start_file(&self.dir, first)?;
        (self.first, self.len) = (first, HEAD.len() as u64);
        Ok(())
    }
    /// deletes the files whose records all are at or before `done`
    pub fn trim(dir: &Path, done: i64) -> io::Result<()> {
        let v = list(dir)?;
        let mut n = 0;
        for w in v.windows(2).take_while(|w| w[1].0 <= done + 1) {
            files::remove(&w[0].1)?;
            n += 1;
        }
        if n > 0 {
            files::sync_dir(dir)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testdir;

    fn add(l: &mut Log, r: &[(u8, &[u8])]) -> io::Result<()> {
        l.append(&mut r.iter().map(|(kind, d)| Rec { id: 0, kind: *kind, n: 1, data: d.to_vec() }).collect::<Vec<_>>())
    }
    fn fill(d: &Path) -> Vec<u8> {
        let mut l = Log::create(d, 1).unwrap();
        add(&mut l, &[(1, b"one"), (1, b"two")]).unwrap();
        add(&mut l, &[(2, b"three")]).unwrap();
        add(&mut l, &[(1, b"four"), (1, b"five"), (3, b"six")]).unwrap();
        fs::read(d.join(name(1))).unwrap()
    }
    /// The log cut at every byte: every whole record before the cut is there, and writing goes on.
    #[test]
    fn cut_at_every_byte() {
        let d = testdir("log-cut");
        let all = fill(&d);
        let (recs, _) = read(&all, 1);
        assert_eq!(recs.len(), 6);
        for n in HEAD.len()..=all.len() {
            let _ = fs::remove_dir_all(&d);
            fs::create_dir_all(&d).unwrap();
            fs::write(d.join(name(1)), &all[..n]).unwrap();
            let whole = read(&all[..n], 1).0;
            let (mut l, got) = Log::open(&d, 0, false).unwrap();
            assert_eq!(got, whole, "cut at {n}");
            add(&mut l, &[(1, b"next")]).unwrap();
            let (_, got) = Log::open(&d, 0, false).unwrap();
            assert_eq!((got.len(), &got.last().unwrap().data[..]), (whole.len() + 1, &b"next"[..]), "cut at {n}");
        }
    }
    /// One damaged byte anywhere: records of the last batch may go, older ones only with an error.
    #[test]
    fn damage_is_never_silent() {
        let d = testdir("log-damage");
        let all = fill(&d);
        for n in 0..all.len() {
            let mut b = all.clone();
            b[n] ^= 0x55;
            let _ = fs::remove_dir_all(&d);
            fs::create_dir_all(&d).unwrap();
            fs::write(d.join(name(1)), &b).unwrap();
            match Log::open(&d, 0, false) {
                Ok((_, got)) => assert!(got.len() >= 3 && got[..] == read(&all, 1).0[..got.len()], "byte {n}: {} records", got.len()),
                Err(e) => {
                    assert!(e.contains("damaged"), "{e}");
                    let (mut l, _) = Log::open(&d, 0, true).unwrap();
                    add(&mut l, &[(1, b"x")]).unwrap();
                    Log::open(&d, 0, false).unwrap();
                }
            }
        }
    }
    #[test]
    fn missing_files_are_errors() {
        let d = testdir("log-missing");
        let mut l = Log::create(&d, 1).unwrap();
        for _ in 0..3 {
            add(&mut l, &[(1, b"a")]).unwrap();
            l.rotate_after(i64::MAX).unwrap();
        }
        assert_eq!(list(&d).unwrap().len(), 4);
        assert_eq!(Log::open(&d, 1, false).unwrap().1.len(), 2);
        assert!(Log::open(&d, 9, false).is_err());
        assert_eq!(Log::open(&d, 9, true).unwrap().0.last_id, 9);
        fs::remove_file(d.join(name(10))).unwrap();
        fs::remove_file(d.join(name(2))).unwrap();
        assert!(Log::open(&d, 0, false).is_err());
        Log::trim(&d, 2).unwrap();
        assert!(Log::open(&d, 0, false).is_err() && Log::open(&d, 2, false).is_ok());
        for (_, p) in list(&d).unwrap() {
            fs::remove_file(p).unwrap();
        }
        assert!(Log::open(&d, 2, false).is_err());
    }
}
