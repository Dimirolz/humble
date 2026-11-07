//! The filesystem layer (Go: fs.go). Everything durable goes through `Fs`, so tests can simulate
//! power loss with a fault-injecting implementation (see tests/crashfs.rs).

use crate::error::Result;
use std::io::{Read, Seek, SeekFrom, Write};
use std::os::unix::fs::FileExt;
use std::path::Path;
use std::sync::Arc;

pub trait File: Send + Sync {
    fn write(&mut self, b: &[u8]) -> Result<()>;
    fn read_at(&self, b: &mut [u8], off: u64) -> Result<()>;
    fn sync(&mut self) -> Result<()>;
    fn size(&self) -> Result<u64>;
    fn truncate(&mut self, n: u64) -> Result<()>;
    /// Stage B (feature mmap): a read-only mapping of the whole file, for immutable files (parts).
    #[cfg(feature = "mmap")]
    fn map(&self) -> Option<memmap2::Mmap> {
        None
    }
}

pub trait Fs: Send + Sync {
    fn mkdir_all(&self, p: &str) -> Result<()>;
    /// Create or truncate; writes go to the cursor, starting at 0.
    fn create(&self, p: &str) -> Result<Box<dyn File>>;
    /// Existing file; writes go to the end.
    fn open_append(&self, p: &str) -> Result<Box<dyn File>>;
    /// Read-only.
    fn open(&self, p: &str) -> Result<Box<dyn File>>;
    fn read_file(&self, p: &str) -> Result<Vec<u8>>;
    fn rename(&self, from: &str, to: &str) -> Result<()>;
    fn remove(&self, p: &str) -> Result<()>;
    /// Sorted names; a missing directory is an empty list.
    fn read_dir(&self, p: &str) -> Result<Vec<String>>;
    fn sync_dir(&self, p: &str) -> Result<()>;
}

pub type FsRef = Arc<dyn Fs>;

pub struct OsFs;

struct OsFile(std::fs::File);

impl File for OsFile {
    fn write(&mut self, b: &[u8]) -> Result<()> {
        Ok(self.0.write_all(b)?)
    }
    fn read_at(&self, b: &mut [u8], off: u64) -> Result<()> {
        Ok(self.0.read_exact_at(b, off)?)
    }
    fn sync(&mut self) -> Result<()> {
        Ok(self.0.sync_all()?)
    }
    fn size(&self) -> Result<u64> {
        Ok(self.0.metadata()?.len())
    }
    #[cfg(feature = "mmap")]
    fn map(&self) -> Option<memmap2::Mmap> {
        // SAFETY: parts are never modified after their rename into place; a removed part's
        // mapping stays valid (the inode lives on until unmapped).
        unsafe { memmap2::Mmap::map(&self.0).ok() }
    }
    fn truncate(&mut self, n: u64) -> Result<()> {
        self.0.set_len(n)?;
        // O_APPEND files write at the end anyway; keep the cursor consistent for others.
        self.0.seek(SeekFrom::End(0))?;
        Ok(())
    }
}

impl Fs for OsFs {
    fn mkdir_all(&self, p: &str) -> Result<()> {
        Ok(std::fs::create_dir_all(p)?)
    }
    fn create(&self, p: &str) -> Result<Box<dyn File>> {
        let f = std::fs::OpenOptions::new().create(true).truncate(true).read(true).write(true).open(p)?;
        Ok(Box::new(OsFile(f)))
    }
    fn open_append(&self, p: &str) -> Result<Box<dyn File>> {
        let f = std::fs::OpenOptions::new().read(true).append(true).open(p)?;
        Ok(Box::new(OsFile(f)))
    }
    fn open(&self, p: &str) -> Result<Box<dyn File>> {
        Ok(Box::new(OsFile(std::fs::File::open(p)?)))
    }
    fn read_file(&self, p: &str) -> Result<Vec<u8>> {
        let mut f = std::fs::File::open(p)?;
        let mut v = Vec::new();
        f.read_to_end(&mut v)?;
        Ok(v)
    }
    fn rename(&self, a: &str, b: &str) -> Result<()> {
        Ok(std::fs::rename(a, b)?)
    }
    fn remove(&self, p: &str) -> Result<()> {
        Ok(std::fs::remove_file(p)?)
    }
    fn read_dir(&self, p: &str) -> Result<Vec<String>> {
        let rd = match std::fs::read_dir(p) {
            Ok(rd) => rd,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
            Err(e) => return Err(e.into()),
        };
        let mut out = Vec::new();
        for e in rd {
            out.push(e?.file_name().to_string_lossy().into_owned());
        }
        out.sort();
        Ok(out)
    }
    fn sync_dir(&self, p: &str) -> Result<()> {
        Ok(std::fs::File::open(p)?.sync_all()?)
    }
}

pub fn os_fs() -> FsRef {
    Arc::new(OsFs)
}

pub fn join(a: &str, b: &str) -> String {
    Path::new(a).join(b).to_string_lossy().into_owned()
}

pub fn dir_of(p: &str) -> String {
    Path::new(p).parent().map(|d| d.to_string_lossy().into_owned()).unwrap_or_else(|| ".".into())
}

/// Writes tmp, fsyncs it, renames it over path and fsyncs the directory.
pub fn write_file_atomic(fs: &dyn Fs, path: &str, data: &[u8], fp: &str) -> Result<()> {
    let tmp = format!("{path}.tmp");
    let mut f = fs.create(&tmp)?;
    f.write(data)?;
    f.sync()?;
    drop(f);
    failpoint(&format!("{fp}-before-rename"));
    fs.rename(&tmp, path)?;
    failpoint(&format!("{fp}-before-dirsync"));
    fs.sync_dir(&dir_of(path))
}

type FailFn = Box<dyn Fn(&str) + Send + Sync>;
static FAILPOINT: std::sync::RwLock<Option<FailFn>> = std::sync::RwLock::new(None);
static FAILPOINT_SET: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Installs the failpoint hook (the crash worker kills itself from it). None in production.
pub fn set_failpoint(f: Option<FailFn>) {
    FAILPOINT_SET.store(f.is_some(), std::sync::atomic::Ordering::SeqCst);
    *FAILPOINT.write().unwrap() = f;
}

pub fn failpoints_on() -> bool {
    FAILPOINT_SET.load(std::sync::atomic::Ordering::Relaxed)
}

#[inline]
pub fn failpoint(name: &str) {
    if failpoints_on() {
        if let Some(f) = FAILPOINT.read().unwrap().as_ref() {
            f(name)
        }
    }
}
