//! A small HTTP/1.1 server on tokio: one task per connection. The blog's web server stands in front of it (TLS, HTTP/2).
use hbapp::http::Req;
use std::future::Future;
use std::io;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::net::{TcpListener, TcpStream};
use tokio::runtime::Builder;
use tokio::sync::OwnedSemaphorePermit;
use tokio::time::{sleep, timeout, timeout_at, Instant};

const MAX_CONNS: usize = 512;
const MAX_HEAD: usize = 32 << 10;
const MAX_BODY: usize = 2 << 20;
/// longer than Caddy (2 min) and nginx (60 s) keep an idle connection: they close first, and no request is lost
const IDLE: Duration = Duration::from_secs(150);
const HEAD_TIME: Duration = Duration::from_secs(10);
const BODY_TIME: Duration = Duration::from_secs(15);

pub enum Body {
    Bytes(Vec<u8>),
    /// an embedded file, gzipped
    Gz(&'static [u8]),
}
pub struct Resp {
    pub status: u16,
    pub headers: Vec<(&'static str, String)>,
    pub body: Body,
}
impl Resp {
    pub fn new(status: u16, body: Vec<u8>) -> Resp {
        Resp { status, headers: vec![], body: Body::Bytes(body) }
    }
    pub fn with(mut self, k: &'static str, v: impl Into<String>) -> Resp {
        self.headers.push((k, v.into()));
        self
    }
    pub fn has(&self, k: &str) -> bool {
        self.headers.iter().any(|h| h.0 == k)
    }
}
impl From<hbapp::http::Resp> for Resp {
    fn from(r: hbapp::http::Resp) -> Resp {
        Resp { status: r.status, headers: r.headers, body: Body::Bytes(r.body) }
    }
}
fn reason(s: u16) -> &'static str {
    match s {
        200 => "OK", 201 => "Created", 202 => "Accepted", 204 => "No Content", 206 => "Partial Content", 301 => "Moved Permanently", 304 => "Not Modified",
        400 => "Bad Request", 401 => "Unauthorized", 403 => "Forbidden", 404 => "Not Found", 405 => "Method Not Allowed", 408 => "Request Timeout", 413 => "Content Too Large",
        416 => "Range Not Satisfiable", 429 => "Too Many Requests", 431 => "Request Header Fields Too Large", 501 => "Not Implemented", 503 => "Service Unavailable", _ => "Internal Server Error",
    }
}

/// What a request needs from the program behind this server.
pub trait App: Send + Sync + 'static {
    /// a page view: a few µs of work, then a wait for the disk that holds no thread
    fn view(&self, req: &mut Req, peer: IpAddr) -> impl Future<Output = Resp> + Send;
    fn is_view(&self, req: &Req) -> bool;
    /// anything else may read files or compute for long: it runs on a thread for blocking work, once it has its permit
    fn permit(&self, req: &Req) -> impl Future<Output = Option<OwnedSemaphorePermit>> + Send;
    fn answer(&self, req: &mut Req, peer: IpAddr) -> Resp;
}

/// Serves until the process ends, with one worker thread per core.
pub fn serve(addr: SocketAddr, h: Arc<impl App>) -> Result<(), String> {
    // the core parses and merges on these stacks
    let run = Builder::new_multi_thread().enable_all().thread_stack_size(1 << 20).build().map_err(|e| e.to_string())?;
    run.block_on(async {
        let l = TcpListener::bind(addr).await.map_err(|e| format!("cannot listen on {addr}: {e}"))?;
        println!("listening on http://{addr}");
        // the future of block_on is not on a worker, a spawned one is
        tokio::spawn(accept(l, h)).await.map_err(|e| e.to_string())
    })
}
async fn accept(l: TcpListener, h: Arc<impl App>) {
    let open = Arc::new(AtomicUsize::new(0));
    loop {
        let Ok((mut s, _)) = l.accept().await else {
            sleep(Duration::from_millis(20)).await; // out of file descriptors: do not spin
            continue;
        };
        if open.load(Ordering::Relaxed) >= MAX_CONNS {
            tokio::spawn(async move { timeout(Duration::from_millis(100), s.write_all(b"HTTP/1.1 503 Service Unavailable\r\nconnection: close\r\ncontent-length: 0\r\n\r\n")).await });
            continue;
        }
        open.fetch_add(1, Ordering::Relaxed);
        let (h, guard) = (h.clone(), Guard(open.clone()));
        tokio::spawn(async move {
            let _ = conn(s, &h, &guard.0).await;
            drop(guard);
        });
    }
}
struct Guard(Arc<AtomicUsize>);
impl Drop for Guard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

/// reads more bytes, at most until `end`
async fn more(s: &TcpStream, buf: &mut Vec<u8>, end: Instant) -> io::Result<usize> {
    loop {
        timeout_at(end, s.readable()).await.map_err(|_| io::ErrorKind::TimedOut)??;
        // no await while it lives, so a waiting connection does not keep these 8 KB
        let mut b = [0; 8192];
        match s.try_read(&mut b) {
            Ok(n) => {
                buf.extend_from_slice(&b[..n]);
                return Ok(n);
            }
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => {}
            Err(e) => return Err(e),
        }
    }
}
async fn send(s: &mut TcpStream, b: &[u8]) -> io::Result<()> {
    timeout(Duration::from_secs(30), s.write_all(b)).await?
}

async fn conn<A: App>(mut s: TcpStream, h: &Arc<A>, open: &AtomicUsize) -> io::Result<()> {
    s.set_nodelay(true)?;
    let peer = s.peer_addr()?.ip().to_canonical();
    let mut buf: Vec<u8> = Vec::new();
    loop {
        let (mut req, keep) = match read(&mut s, &mut buf).await {
            Ok(Some(r)) => r,
            Ok(None) => return Ok(()),
            Err(Ok(status)) => {
                let _ = send(&mut s, &render(None, Resp::new(status, reason(status).as_bytes().to_vec()), false)).await;
                return Ok(());
            }
            Err(Err(e)) => return Err(e),
        };
        let keep = keep && open.load(Ordering::Relaxed) < MAX_CONNS / 2;
        let out = if h.is_view(&req) {
            let r = h.view(&mut req, peer).await;
            render(Some(&req), r, keep)
        } else {
            let (h, permit) = (h.clone(), h.permit(&req).await);
            tokio::task::spawn_blocking(move || {
                let r = h.answer(&mut req, peer);
                drop(permit);
                render(Some(&req), r, keep)
            }).await?
        };
        send(&mut s, &out).await?;
        if !keep {
            return Ok(());
        }
    }
}

type ReadErr = Result<u16, io::Error>;
/// The next request and whether the connection may stay open; None: the client left. Err(Ok(status)): refuse and close.
async fn read(s: &mut TcpStream, buf: &mut Vec<u8>) -> Result<Option<(Req, bool)>, ReadErr> {
    let start = Instant::now();
    let mut end = if buf.is_empty() { start + IDLE } else { start + HEAD_TIME };
    let (mut req, len, chunked, keep, wait100, used) = loop {
        if !buf.is_empty() {
            let mut hs = [httparse::EMPTY_HEADER; 64];
            let mut p = httparse::Request::new(&mut hs);
            match p.parse(buf) {
                Ok(httparse::Status::Complete(n)) => {
                    let headers: Vec<(String, String)> = p.headers.iter().map(|h| (h.name.to_ascii_lowercase(), String::from_utf8_lossy(h.value).trim_matches([' ', '\t']).to_string())).collect();
                    let target = p.path.unwrap_or("/");
                    // absolute form (http://host/path): only the path counts
                    let target = target.find("://").and_then(|i| target[i + 3..].find('/').map(|j| &target[i + 3 + j..])).unwrap_or(target);
                    let (path, query) = target.split_once('?').unwrap_or((target, ""));
                    let r = Req { method: p.method.unwrap_or("").into(), path: path.into(), query: query.split('#').next().unwrap_or("").into(), headers, ..Req::default() };
                    let te = r.header_list("transfer-encoding").to_ascii_lowercase();
                    let lens: Vec<&String> = r.headers.iter().filter(|h| h.0 == "content-length").map(|h| &h.1).collect();
                    // two ways to say where the body ends: refuse, a proxy may have read it the other way
                    if (!te.is_empty() && (te != "chunked" || !lens.is_empty() || p.version == Some(0))) || lens.windows(2).any(|w| w[0] != w[1]) {
                        return Err(Ok(400));
                    }
                    let len = match lens.first() {
                        None => 0,
                        Some(l) if l.bytes().all(|c| c.is_ascii_digit()) && !l.is_empty() => l.parse::<usize>().map_err(|_| Ok(413))?,
                        _ => return Err(Ok(400)),
                    };
                    let c = r.header_list("connection").to_ascii_lowercase();
                    let keep = if p.version == Some(1) { !c.contains("close") } else { c.contains("keep-alive") };
                    let wait = r.header("expect").is_some_and(|e| e.eq_ignore_ascii_case("100-continue"));
                    break (r, len, !te.is_empty(), keep, wait, n);
                }
                Ok(httparse::Status::Partial) if buf.len() < MAX_HEAD => {}
                Ok(httparse::Status::Partial) | Err(httparse::Error::TooManyHeaders) => return Err(Ok(431)),
                Err(_) => return Err(Ok(400)),
            }
        }
        let fresh = buf.is_empty();
        match more(s, buf, end).await {
            Ok(0) => return Ok(None),
            Ok(_) if fresh => end = Instant::now() + HEAD_TIME,
            Ok(_) => {}
            Err(e) if matches!(e.kind(), io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock) => return if fresh { Ok(None) } else { Err(Ok(408)) },
            Err(e) => return Err(Err(e)),
        }
    };
    buf.drain(..used);
    if len > MAX_BODY {
        return Err(Ok(413));
    }
    if wait100 && (len > 0 || chunked) && buf.is_empty() {
        send(s, b"HTTP/1.1 100 Continue\r\n\r\n").await.map_err(Err)?;
    }
    let end = Instant::now() + BODY_TIME;
    let s = &*s;
    let fill = async |buf: &mut Vec<u8>| match more(s, buf, end).await {
        Ok(0) => Err(Ok(400)),
        Ok(_) => Ok(()),
        Err(e) if matches!(e.kind(), io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock) => Err(Ok(408)),
        Err(e) => Err(Err(e)),
    };
    if !chunked {
        while buf.len() < len {
            fill(buf).await?;
        }
        req.body = buf.drain(..len).collect();
        return Ok(Some((req, keep)));
    }
    loop {
        let (n, size) = loop {
            match httparse::parse_chunk_size(buf) {
                Ok(httparse::Status::Complete(x)) => break x,
                Ok(httparse::Status::Partial) if buf.len() < 1024 => fill(buf).await?,
                _ => return Err(Ok(400)),
            }
        };
        if size as usize > MAX_BODY || req.body.len() + size as usize > MAX_BODY {
            return Err(Ok(413));
        }
        let size = size as usize;
        while buf.len() < n + size + 2 {
            fill(buf).await?;
        }
        if &buf[n + size..n + size + 2] != b"\r\n" {
            // after the last chunk trailers may follow; nobody sends them here
            return Err(Ok(400));
        }
        req.body.extend_from_slice(&buf[n..n + size]);
        buf.drain(..n + size + 2);
        if size == 0 {
            return Ok(Some((req, keep)));
        }
    }
}

fn render(req: Option<&Req>, r: Resp, keep: bool) -> Vec<u8> {
    let takes_gz = req.is_some_and(|q| q.header_list("accept-encoding").split(',').any(|e| {
        let mut p = e.split(';');
        p.next().map(str::trim) == Some("gzip") && p.next().is_none_or(|q| q.trim().strip_prefix("q=").and_then(|q| q.parse::<f32>().ok()).is_none_or(|q| q > 0.0))
    }));
    let text = r.headers.iter().any(|h| h.0 == "content-type" && (h.1.starts_with("application/json") || h.1.starts_with("application/x-ndjson")));
    let partial = r.status == 206 || r.has("accept-ranges");
    use std::fmt::Write as _;
    let mut head = String::with_capacity(512 + if let Body::Bytes(b) = &r.body { b.len() } else { 0 });
    let _ = write!(head, "HTTP/1.1 {} {}\r\n", r.status, reason(r.status));
    for (k, v) in &r.headers {
        head.extend([k, ": "]);
        head.extend(v.chars().map(|c| if matches!(c, '\r' | '\n') { ' ' } else { c }));
        head.push_str("\r\n");
    }
    let gz;
    let (body, encoded): (&[u8], bool) = match &r.body {
        Body::Gz(z) if takes_gz => (z, true),
        Body::Gz(z) => {
            gz = gunzip(z);
            (&gz, false)
        }
        Body::Bytes(b) if takes_gz && text && !partial && b.len() > 1024 => {
            gz = hbapp::gzip(b);
            (&gz, true)
        }
        Body::Bytes(b) => (b, false),
    };
    if matches!(r.body, Body::Gz(_)) || (text && !partial) {
        head.push_str("vary: accept-encoding\r\n");
    }
    if encoded {
        head.push_str("content-encoding: gzip\r\n");
    }
    if !matches!(r.status, 204 | 304) && !r.has("content-length") {
        let _ = write!(head, "content-length: {}\r\n", body.len());
    }
    head.push_str(if keep { "connection: keep-alive\r\n\r\n" } else { "connection: close\r\n\r\n" });
    let mut o = head.into_bytes();
    if !req.is_some_and(|q| q.method == "HEAD") && !matches!(r.status, 204 | 304) {
        o.extend_from_slice(body);
    }
    o
}
/// an embedded file (gzip without optional header fields, from gen.mjs)
fn gunzip(z: &[u8]) -> Vec<u8> {
    miniz_oxide::inflate::decompress_to_vec(&z[10..z.len() - 8]).expect("embedded file")
}
