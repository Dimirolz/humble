//! Native build of the core: the same api::call over stdin/stdout frames, for tests and as the
//! native baseline for the Go wazero host. Frame in: u32 op | u32 len | request; out: u32 status |
//! u32 len | response (little-endian). `hbcore selftest` runs nothing but a version call.
use std::io::{self, Read, Write};

fn main() -> io::Result<()> {
    if std::env::args().nth(1).as_deref() == Some("selftest") {
        let r = hbcore::api::call(5, &hbcore::api::write_msg(b"{}", &[])).unwrap_or_else(|e| e);
        io::stdout().write_all(&r[4..r.len() - 4])?;
        println!();
        return Ok(());
    }
    let mut stdin = io::BufReader::with_capacity(1 << 16, io::stdin().lock());
    let mut stdout = io::BufWriter::with_capacity(1 << 16, io::stdout().lock());
    let mut req = Vec::new();
    loop {
        let mut hdr = [0u8; 8];
        match stdin.read_exact(&mut hdr) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => break,
            Err(e) => return Err(e),
        }
        let op = u32::from_le_bytes(hdr[0..4].try_into().unwrap());
        let len = u32::from_le_bytes(hdr[4..8].try_into().unwrap()) as usize;
        req.resize(len, 0);
        stdin.read_exact(&mut req)?;
        let (status, out) = match hbcore::api::call(op, &req) {
            Ok(o) => (0u32, o),
            Err(o) => (1, o),
        };
        stdout.write_all(&status.to_le_bytes())?;
        stdout.write_all(&(out.len() as u32).to_le_bytes())?;
        stdout.write_all(&out)?;
        stdout.flush()?;
    }
    Ok(())
}
