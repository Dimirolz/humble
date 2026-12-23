//! Every change to the disk goes through here: durable replace, append, truncate, delete. With the `faults` feature
//! the n-th operation can be a crash, a power loss or a full disk (HUMBLE_FAULT, tests only).
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::{chown, MetadataExt, OpenOptionsExt};
use std::path::Path;

/// the file appears complete or not at all: temporary file, fsync, rename, fsync of the directory
pub fn replace(path: &Path, bytes: &[u8]) -> io::Result<()> {
    write_new(path, bytes)?;
    sync_dir(path.parent().unwrap())
}
/// `replace` without the directory fsync: the caller syncs the directory once for several files
pub fn write_new(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let tmp = path.with_extension("tmp");
    let r = (|| {
        let mut f = create(&tmp)?;
        write(&mut f, &tmp, bytes)?;
        sync(&f, &tmp)?;
        own(&f, &tmp)?;
        rename(&tmp, path)
    })();
    if r.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    r
}
pub fn create(path: &Path) -> io::Result<File> {
    fault::step(fault::Op::Create(path))?;
    OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(path)
}
pub fn write(f: &mut File, path: &Path, bytes: &[u8]) -> io::Result<()> {
    fault::step(fault::Op::Write(f, path, bytes))?;
    f.write_all(bytes)
}
pub fn sync(f: &File, path: &Path) -> io::Result<()> {
    fault::step(fault::Op::Sync(path))?;
    f.sync_all()?;
    fault::synced(f, path);
    Ok(())
}
pub fn truncate(f: &File, path: &Path, len: u64) -> io::Result<()> {
    fault::step(fault::Op::Other(path))?;
    f.set_len(len)
}
pub fn rename(from: &Path, to: &Path) -> io::Result<()> {
    fault::step(fault::Op::Rename(from, to))?;
    fs::rename(from, to)
}
pub fn remove(path: &Path) -> io::Result<()> {
    fault::step(fault::Op::Remove(path))?;
    match fs::remove_file(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        r => r,
    }
}
pub fn sync_dir(dir: &Path) -> io::Result<()> {
    fault::step(fault::Op::SyncDir(dir))?;
    File::open(dir)?.sync_all()?;
    fault::dir_synced(dir);
    Ok(())
}
/// a file that is only locked, never read
pub fn open_lock(path: &Path) -> io::Result<File> {
    let new = !path.exists();
    let f = OpenOptions::new().create(true).truncate(false).write(true).mode(0o600).open(path)?;
    if new {
        own(&f, path)?;
    }
    Ok(f)
}
/// a root command writing into the service's directory: the service must still be able to use the file
fn own(f: &File, path: &Path) -> io::Result<()> {
    if let Some(d) = path.parent().and_then(|p| fs::metadata(p).ok()) {
        let m = f.metadata()?;
        if (d.uid(), d.gid()) != (m.uid(), m.gid()) {
            chown(path, Some(d.uid()), Some(d.gid()))?;
        }
    }
    Ok(())
}
/// overwrites a small secret file, then deletes it
pub fn wipe(path: &Path) -> io::Result<()> {
    if let Ok(mut f) = OpenOptions::new().write(true).open(path) {
        let n = f.metadata()?.len() as usize;
        write(&mut f, path, &vec![0; n])?;
        sync(&f, path)?;
    }
    remove(path)?;
    sync_dir(path.parent().unwrap())
}
pub fn make_dir(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    if path.is_dir() {
        return Ok(());
    }
    if let Some(p) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        make_dir(p)?;
    }
    fs::DirBuilder::new().mode(0o700).create(path)?;
    let parent = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    if let (Ok(p), Ok(m)) = (fs::metadata(parent), fs::metadata(path)) {
        if p.uid() != m.uid() && p.uid() != 0 {
            let _ = chown(path, Some(p.uid()), Some(p.gid()));
        }
    }
    File::open(parent)?.sync_all()
}
pub fn random(n: usize) -> Vec<u8> {
    let mut b = vec![0; n];
    File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut b)).expect("/dev/urandom");
    b
}

/// CRC-32 (IEEE), as in gzip
pub fn crc32(b: &[u8]) -> u32 {
    const T: [u32; 256] = {
        let (mut t, mut i) = ([0u32; 256], 0);
        while i < 256 {
            let (mut c, mut k) = (i as u32, 0);
            while k < 8 {
                c = if c & 1 != 0 { 0xEDB8_8320 ^ (c >> 1) } else { c >> 1 };
                k += 1;
            }
            t[i] = c;
            i += 1;
        }
        t
    };
    !b.iter().fold(!0, |c, x| T[((c ^ *x as u32) & 255) as usize] ^ (c >> 8))
}

#[cfg(not(feature = "faults"))]
mod fault {
    use std::{fs::File, io, path::Path};
    #[allow(dead_code)]
    pub enum Op<'a> {
        Create(&'a Path),
        Write(&'a mut File, &'a Path, &'a [u8]),
        Sync(&'a Path),
        Other(&'a Path),
        Rename(&'a Path, &'a Path),
        Remove(&'a Path),
        SyncDir(&'a Path),
    }
    #[inline(always)]
    pub fn step(_: Op) -> io::Result<()> {
        Ok(())
    }
    pub fn synced(_: &File, _: &Path) {}
    pub fn dir_synced(_: &Path) {}
}

/// HUMBLE_FAULT=kill:N    the process dies at operation N; a write is half done, the page cache survives
/// HUMBLE_FAULT=power:N   ... and everything not fsynced is gone: file tails, new names, renames, deletions
/// HUMBLE_FAULT=full:N:M  operations N..N+M that need space fail with ENOSPC, a write is half done
/// HUMBLE_FAULT=count:0   nothing fails; the number of operations so far is kept in the file $HUMBLE_FAULT_COUNT
#[cfg(feature = "faults")]
mod fault {
    use std::collections::HashMap;
    use std::fs::{self, File, OpenOptions};
    use std::io::{self, Write};
    use std::path::{Path, PathBuf};
    use std::sync::{Mutex, OnceLock};

    #[allow(dead_code)]
    pub enum Op<'a> {
        Create(&'a Path),
        Write(&'a mut File, &'a Path, &'a [u8]),
        Sync(&'a Path),
        Other(&'a Path),
        Rename(&'a Path, &'a Path),
        Remove(&'a Path),
        SyncDir(&'a Path),
    }
    enum Undo {
        Create(PathBuf),
        Rename(PathBuf, PathBuf, Option<Vec<u8>>),
        Remove(PathBuf, Vec<u8>),
    }
    struct S {
        mode: String,
        at: u64,
        len: u64,
        n: u64,
        /// file -> bytes known to be on the disk
        dirty: HashMap<PathBuf, u64>,
        undo: Vec<Undo>,
    }
    fn state() -> &'static Mutex<S> {
        static ST: OnceLock<Mutex<S>> = OnceLock::new();
        ST.get_or_init(|| {
            let v = std::env::var("HUMBLE_FAULT").unwrap_or_default();
            let mut p = v.split(':');
            let mode = p.next().unwrap_or("").to_string();
            let mut num = || p.next().and_then(|x| x.parse().ok()).unwrap_or(0);
            Mutex::new(S { mode, at: num(), len: num(), n: 0, dirty: HashMap::new(), undo: vec![] })
        })
    }
    pub fn step(op: Op) -> io::Result<()> {
        let mut s = state().lock().unwrap_or_else(|e| e.into_inner());
        if s.mode.is_empty() {
            return Ok(());
        }
        s.n += 1;
        if s.mode == "count" {
            if let Ok(p) = std::env::var("HUMBLE_FAULT_COUNT") {
                let _ = fs::write(p, s.n.to_string());
            }
        }
        let hit = s.at > 0 && s.n >= s.at;
        if hit && s.mode == "full" && s.n < s.at + s.len {
            match op {
                Op::Write(f, _, b) => {
                    f.write_all(&b[..b.len() / 2])?;
                    return Err(io::Error::from(io::ErrorKind::StorageFull));
                }
                Op::Create(_) | Op::Rename(..) => return Err(io::Error::from(io::ErrorKind::StorageFull)),
                _ => {}
            }
        } else if hit && (s.mode == "kill" || s.mode == "power") {
            if let Op::Write(f, _, b) = op {
                let _ = f.write_all(&b[..b.len() / 2]);
            }
            if s.mode == "power" {
                lose(&mut s);
            }
            std::process::abort();
        } else {
            track(&mut s, op);
        }
        Ok(())
    }
    fn track(s: &mut S, op: Op) {
        match op {
            Op::Create(p) => {
                if !p.exists() {
                    s.undo.push(Undo::Create(p.into()));
                }
                s.dirty.insert(p.into(), 0);
            }
            Op::Write(f, p, _) => {
                let n = f.metadata().map_or(0, |m| m.len());
                s.dirty.entry(p.into()).or_insert(n);
            }
            Op::Rename(a, b) => {
                s.undo.push(Undo::Rename(a.into(), b.into(), fs::read(b).ok()));
                if let Some(n) = s.dirty.remove(a) {
                    s.dirty.insert(b.into(), n);
                }
            }
            Op::Remove(p) => {
                if let Ok(b) = fs::read(p) {
                    s.undo.push(Undo::Remove(p.into(), b));
                }
            }
            Op::Sync(_) | Op::SyncDir(_) | Op::Other(_) => {}
        }
    }
    fn lose(s: &mut S) {
        for (p, n) in &s.dirty {
            if let Ok(f) = OpenOptions::new().write(true).open(p) {
                if f.metadata().is_ok_and(|m| m.len() > *n) {
                    let _ = f.set_len(*n);
                }
            }
        }
        for u in s.undo.drain(..).rev() {
            let _ = match u {
                Undo::Create(p) => fs::remove_file(p),
                Undo::Rename(a, b, old) => fs::rename(&b, a).and_then(|_| old.map_or(Ok(()), |o| fs::write(b, o))),
                Undo::Remove(p, b) => fs::write(p, b),
            };
        }
    }
    pub fn synced(f: &File, p: &Path) {
        let mut s = state().lock().unwrap_or_else(|e| e.into_inner());
        if !s.mode.is_empty() {
            let n = f.metadata().map_or(0, |m| m.len());
            s.dirty.insert(p.into(), n);
        }
    }
    pub fn dir_synced(d: &Path) {
        let mut s = state().lock().unwrap_or_else(|e| e.into_inner());
        s.undo.retain(|u| match u {
            Undo::Create(p) | Undo::Rename(_, p, _) | Undo::Remove(p, _) => p.parent() != Some(d),
        });
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn crc() {
        assert_eq!(super::crc32(b"123456789"), 0xCBF4_3926);
    }
}
