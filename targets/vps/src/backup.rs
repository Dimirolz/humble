//! `humble backup FILE.tar`: a copy that is consistent while the server runs. For every site first the manifest, then
//! the files it names (they never change and stay for 15 minutes after they are replaced), then the log after it.
//! The daily salts are never in it. To restore, unpack it into an empty data directory.
use crate::log;
use hbapp::site::Manifest;
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::Path;

fn header(name: &str, size: usize) -> io::Result<[u8; 512]> {
    let mut h = [0u8; 512];
    let mut put = |at: usize, s: &str| h[at..at + s.len()].copy_from_slice(s.as_bytes());
    // ustar: up to 100 characters of name, up to 155 more in front of a slash
    let cut = if name.len() <= 100 { 0 } else { name[..name.len().min(156)].rfind('/').filter(|i| name.len() - i - 1 <= 100).ok_or_else(|| io::Error::other(format!("{name}: name too long")))? + 1 };
    put(0, &name[cut..]);
    put(345, name[..cut].trim_end_matches('/'));
    put(100, "0000600\0");
    put(108, "0000000\0");
    put(116, "0000000\0");
    put(124, &format!("{size:011o}\0"));
    put(136, &format!("{:011o}\0", crate::time::now_us() / 1_000_000));
    put(148, "        ");
    put(156, "0");
    put(257, "ustar\x0000");
    let sum: u32 = h.iter().map(|b| *b as u32).sum();
    h[148..156].copy_from_slice(format!("{sum:06o}\0 ").as_bytes());
    Ok(h)
}
fn add(o: &mut dyn Write, name: &str, b: &[u8]) -> io::Result<()> {
    o.write_all(&header(name, b.len())?)?;
    o.write_all(b)?;
    o.write_all(&vec![0; b.len().div_ceil(512) * 512 - b.len()])
}
/// a file that may be missing
fn maybe(o: &mut dyn Write, data: &Path, name: &str) -> io::Result<()> {
    match fs::read(data.join(name)) {
        Ok(b) => add(o, name, &b),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    }
}

/// one site's files as they belong together; an error when they changed in the meantime
fn site(dir: &Path) -> Result<Vec<(String, Vec<u8>)>, String> {
    let man = fs::read(dir.join("manifest")).map_err(|e| format!("manifest: {e}"))?;
    let m = Manifest::read(&man)?;
    let names = m.objects(&|n| fs::read(dir.join(n)).map_err(|e| format!("{n}: {e}")))?;
    let done = m.log_pos;
    let mut out = vec![("manifest".to_string(), man)];
    let mut next = None;
    for (first, p) in log::list(&dir.join("log")).map_err(|e| e.to_string())? {
        let b = fs::read(&p).map_err(|e| format!("{}: {e}", p.display()))?;
        if next.is_some_and(|n| n != first) || (next.is_none() && first > done + 1) {
            return Err("the log moved on".into());
        }
        let (recs, good) = log::read(&b, first);
        next = Some(first + recs.len() as i64);
        out.push((format!("log/{}", p.file_name().unwrap().to_string_lossy()), b[..good].to_vec()));
    }
    if next.is_none_or(|n| n <= done) {
        return Err("the log moved on".into());
    }
    for n in names {
        let b = fs::read(dir.join(&n)).map_err(|e| format!("{n}: {e}"))?;
        out.push((n, b));
    }
    Ok(out)
}

pub fn run(data: &Path, to: &Path) -> Result<u64, String> {
    let tmp = to.with_extension("tar.part");
    let r = (|| {
        use std::os::unix::fs::OpenOptionsExt;
        let io = |e: io::Error| format!("{}: {e}", tmp.display());
        let f = File::options().write(true).create(true).truncate(true).mode(0o600).open(&tmp).map_err(io)?;
        let mut o = io::BufWriter::new(f);
        for n in ["config.json", "keys.json"] {
            maybe(&mut o, data, n).map_err(io)?;
        }
        let mut hosts: Vec<String> = fs::read_dir(data.join("sites")).map_err(|e| format!("{}: {e}", data.display()))?.flatten().filter_map(|e| e.file_name().into_string().ok()).filter(|h| crate::config::valid_site(h)).collect();
        hosts.sort();
        for h in hosts {
            let dir = data.join("sites").join(&h);
            let mut tries = 0;
            let files = loop {
                match site(&dir) {
                    Ok(f) => break f,
                    Err(e) if tries == 5 => return Err(format!("{h}: {e}")),
                    Err(_) => tries += 1,
                }
                std::thread::sleep(std::time::Duration::from_millis(300));
            };
            for (n, b) in files {
                add(&mut o, &format!("sites/{h}/{n}"), &b).map_err(io)?;
            }
            maybe(&mut o, data, &format!("sites/{h}/notes.json")).map_err(io)?;
        }
        o.write_all(&[0; 1024]).map_err(io)?;
        let f = o.into_inner().map_err(|e| e.to_string())?;
        f.sync_all().map_err(io)?;
        fs::rename(&tmp, to).map_err(io)?;
        Ok(f.metadata().map_err(io)?.len())
    })();
    if r.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    r
}
