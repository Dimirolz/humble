//! humble for a server: one program with the collector, the storage, the dashboard and the agents' API. See docs/VPS.md.
mod agentq;
mod api;
mod backup;
mod channels;
mod config;
mod core;
mod engine;
mod files;
mod geo;
mod http;
mod js;
mod keys;
mod log;
mod mcp;
mod notes;
mod raw;
mod serve;
mod site;
mod time;
mod traffic;
mod v1;

use api::App;
use config::Config;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

const HELP: &str = "humble: cookieless web analytics in one program

  humble setup --site HOST [--tz ZONE] [--public] [--systemd]
        first run: makes the data directory and prints the owner's key once. With --systemd (as root) also a system
        user and a service that starts now and at boot. Run it again with another --site to add a site.
  humble serve [--listen ADDR] [--accept-damage]
        the server itself (the service runs this)
  humble key                      a new owner key; the old one stops working
  humble token create [--name N] [--scope read|annotate|raw|annotate,raw]
  humble token list | revoke ID   keys for agents
  humble backup FILE.tar          a consistent copy, also while the server runs
  humble unit                     prints the systemd unit

Every command takes --data DIR (default: $HUMBLE_DATA, else /var/lib/humble).
";
const DATA: &str = "/var/lib/humble";
const BIN: &str = "/usr/local/bin/humble";
const UNIT: &str = "/etc/systemd/system/humble.service";

struct Args {
    words: Vec<String>,
    opts: BTreeMap<String, String>,
}
impl Args {
    fn read(flags: &[&str], values: &[&str]) -> Result<Args, String> {
        let mut a = Args { words: vec![], opts: BTreeMap::new() };
        let mut it = std::env::args().skip(1);
        while let Some(x) = it.next() {
            let Some(o) = x.strip_prefix("--") else {
                a.words.push(x);
                continue;
            };
            let (k, v) = o.split_once('=').map_or((o, None), |(k, v)| (k, Some(v.to_string())));
            if flags.contains(&k) && v.is_none() {
                a.opts.insert(k.into(), String::new());
            } else if values.contains(&k) {
                let v = v.or_else(|| it.next()).ok_or(format!("--{k} needs a value"))?;
                a.opts.insert(k.into(), v);
            } else {
                return Err(format!("unknown option {x} (see `humble help`)"));
            }
        }
        Ok(a)
    }
    fn get(&self, k: &str) -> Option<&str> {
        self.opts.get(k).map(|s| &s[..])
    }
    fn has(&self, k: &str) -> bool {
        self.opts.contains_key(k)
    }
    fn data(&self) -> PathBuf {
        self.get("data").map(PathBuf::from).or_else(|| std::env::var_os("HUMBLE_DATA").map(PathBuf::from)).unwrap_or_else(|| DATA.into())
    }
}

fn main() -> ExitCode {
    let r = Args::read(&["public", "systemd", "accept-damage", "help", "version"], &["data", "site", "tz", "listen", "name", "scope"]).and_then(|a| {
        let w: Vec<&str> = a.words.iter().map(|s| &s[..]).collect();
        if a.has("help") {
            print!("{HELP}");
            return Ok(());
        }
        if a.has("version") {
            println!("humble {}", env!("CARGO_PKG_VERSION"));
            return Ok(());
        }
        match w[..] {
            ["setup"] => setup(&a),
            ["serve"] => serve_all(&a),
            ["key"] => new_key(&a.data()),
            ["token", ..] => token(&a, &w[1..]),
            ["backup", file] => {
                let n = backup::run(&a.data(), Path::new(file))?;
                println!("{file}: {n} bytes");
                Ok(())
            }
            ["unit"] => {
                print!("{}", unit(&std::env::current_exe().unwrap_or(BIN.into()), &a.data()));
                Ok(())
            }
            [] | ["help"] => {
                print!("{HELP}");
                Ok(())
            }
            ["version"] => {
                println!("humble {}", env!("CARGO_PKG_VERSION"));
                Ok(())
            }
            _ => Err(format!("no such command: {} (see `humble help`)", w.join(" "))),
        }
    });
    match r {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("humble: {e}");
            ExitCode::FAILURE
        }
    }
}

// ----------------------------------------------------------------------------------------------- serve

fn serve_all(a: &Args) -> Result<(), String> {
    let data = a.data();
    let cfg = Config::load(&data)?;
    // two servers over one directory would write over each other
    let lock = files::open_lock(&data.join("lock")).map_err(|e| format!("{}: {e}", data.display()))?;
    if lock.try_lock().is_err() {
        return Err(format!("{}: another humble is running on this directory", data.display()));
    }
    let listen = a.get("listen").unwrap_or(&cfg.listen).parse().map_err(|_| "--listen: an address like 127.0.0.1:8787")?;
    // a background thread that dies would leave a server that takes events and never stores them
    let usual = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |i| {
        usual(i);
        if std::thread::current().name().is_some() {
            std::process::exit(70);
        }
    }));
    let app = Arc::new(App {
        geo: geo::Geo::open(&data)?, keys: keys::Keys::new(&data), cfg: RwLock::new(Arc::new(cfg.clone())), sites: RwLock::new(BTreeMap::new()), test: std::env::var("HUMBLE_TEST_MODE").as_deref() == Ok("1"),
        accept: a.has("accept-damage"), raw: Mutex::new(vec![]), warned: false.into(), data,
    });
    open_sites(&app, &cfg)?;
    let b = app.clone();
    std::thread::Builder::new().name("maintenance".into()).spawn(move || maintain(&b)).map_err(|e| e.to_string())?;
    http::serve(listen, move |r| api::handle(&app, r))?;
    drop(lock);
    Ok(())
}
fn open_sites(app: &App, cfg: &Config) -> Result<(), String> {
    for h in &cfg.sites {
        if !app.sites.read().unwrap().contains_key(h) {
            let s = site::Site::open(&app.data.join("sites").join(h), h, app.accept)?;
            app.sites.write().unwrap().insert(h.clone(), s);
        }
    }
    Ok(())
}
/// Once a second: a changed config.json, compaction, old salts.
fn maintain(app: &App) {
    let stamp = || std::fs::metadata(config::path(&app.data)).ok().map(|m| (m.modified().ok(), m.len()));
    let mut seen = stamp();
    let mut wait: BTreeMap<String, Instant> = BTreeMap::new();
    let mut salts = Instant::now() - Duration::from_secs(3600);
    loop {
        std::thread::sleep(Duration::from_secs(1));
        let s = stamp();
        if s != seen {
            seen = s;
            match Config::load(&app.data).and_then(|c| open_sites(app, &c).map(|_| c)) {
                Ok(c) => {
                    *app.cfg.write().unwrap() = Arc::new(c);
                    println!("config.json read again");
                }
                Err(e) => eprintln!("config.json is not used, the last good one stays: {e}"),
            }
        }
        let all: Vec<Arc<site::Site>> = app.sites.read().unwrap().values().cloned().collect();
        for s in all {
            if s.paused.load(std::sync::atomic::Ordering::Relaxed) || wait.get(&s.host).is_some_and(|t| *t > Instant::now()) {
                continue;
            }
            loop {
                match s.tick(time::now_us(), false) {
                    Ok(Some(_)) => {}
                    Ok(None) => break,
                    Err(e) => {
                        // nothing was changed; the log still has it all
                        eprintln!("{}: compaction failed, next try in 30 s: {e}", s.host);
                        wait.insert(s.host.clone(), Instant::now() + Duration::from_secs(30));
                        break;
                    }
                }
            }
            // test data lives in the past: its salts must stay
            if !app.test && salts.elapsed() >= Duration::from_secs(600) {
                s.drop_salts(time::now_us());
            }
        }
        if salts.elapsed() >= Duration::from_secs(600) {
            salts = Instant::now();
        }
    }
}

// --------------------------------------------------------------------------------------- setup and keys

fn is_root() -> bool {
    use std::os::unix::fs::MetadataExt;
    std::fs::metadata("/proc/self").is_ok_and(|m| m.uid() == 0)
}
fn run(cmd: &str, args: &[&str]) -> Result<(), String> {
    let o = Command::new(cmd).args(args).output().map_err(|e| format!("{cmd}: {e}"))?;
    if o.status.success() {
        return Ok(());
    }
    Err(format!("{cmd} {}: {}", args.join(" "), String::from_utf8_lossy(&o.stderr).trim()))
}
/// the machine's time zone
fn local_tz() -> String {
    let link = std::fs::read_link("/etc/localtime").ok().and_then(|p| p.to_str().and_then(|s| s.split_once("zoneinfo/").map(|x| x.1.to_string())));
    link.or_else(|| std::fs::read_to_string("/etc/timezone").ok().map(|s| s.trim().to_string())).filter(|z| time::valid_tz(z)).unwrap_or("UTC".into())
}
fn dashboard_link(site: &str, key: &str) -> String {
    format!("https://{site}/_a/#token={key}")
}

fn setup(a: &Args) -> Result<(), String> {
    let site = a.get("site").ok_or("--site: the blog's hostname, e.g. --site blog.example.com")?.trim().to_lowercase();
    let site = site.trim_start_matches("https://").trim_start_matches("http://").trim_end_matches('/').to_string();
    if !config::valid_site(&site) {
        return Err(format!("--site: {site:?} is not a hostname"));
    }
    if a.get("tz").is_some_and(|z| !time::valid_tz(z)) {
        return Err(format!("--tz: {:?} is not a time zone (an IANA name like Europe/Berlin)", a.get("tz").unwrap()));
    }
    let systemd = a.has("systemd");
    if systemd && !is_root() {
        return Err("--systemd needs root (sudo)".into());
    }
    let data = a.data();
    let io = |e: std::io::Error| format!("{}: {e}", data.display());
    if systemd {
        service_user(&data)?;
    }
    files::make_dir(&data.join("sites")).map_err(io)?;
    let old = config::path(&data).exists();
    let mut key = None;
    let mut c = if old { Config::load(&data)? } else { Config::new(&site, a.get("tz").unwrap_or(&local_tz())) };
    if old {
        if !c.sites.contains(&site) {
            c.sites.push(site.clone());
        }
        if let Some(z) = a.get("tz") {
            c.tz = z.into();
        }
    } else {
        let k = format!("hb_ow_{}", keys::random_text(40, keys::LETTERS));
        c.owner_sha256 = js::sha256_hex(k.as_bytes());
        key = Some(k);
    }
    c.public |= a.has("public");
    if let Some(l) = a.get("listen") {
        c.listen = l.into();
    }
    c.save(&data).map_err(io)?;
    Config::load(&data)?;
    if systemd {
        service(&data, &c.listen)?;
    }
    println!("{} {site}, time zone {}, data in {}\n", if old { "Updated:" } else { "Set up:" }, c.tz, data.display());
    if old && !systemd {
        println!("A running server takes the change up within a second.\n");
    } else if !systemd {
        println!("Start it:\n  humble serve{}\n", if data == Path::new(DATA) { String::new() } else { format!(" --data {}", data.display()) });
    }
    println!("Send {site}/_a/* to http://{} in the blog's web server (docs/VPS.md has the lines for Caddy and nginx).\n", c.listen);
    println!("Put this into every page, before </head>:\n  <script defer src=\"/_a/script.js\" data-site=\"{site}\"></script>\n");
    match key {
        Some(k) => println!("The dashboard with your key. It is shown only now, keep it (a lost one: `humble key`):\n  {}", dashboard_link(&site, &k)),
        None => println!("The dashboard: https://{site}/_a/ (your key stays the same)"),
    }
    Ok(())
}
fn service_user(data: &Path) -> Result<(), String> {
    if run("id", &["-u", "humble"]).is_err() {
        run("useradd", &["--system", "--user-group", "--no-create-home", "--home-dir", DATA, "--shell", "/usr/sbin/nologin", "humble"])?;
    }
    files::make_dir(data).map_err(|e| format!("{}: {e}", data.display()))?;
    run("chown", &["-R", "humble:humble", &data.to_string_lossy()])
}
fn service(data: &Path, listen: &str) -> Result<(), String> {
    let me = std::env::current_exe().map_err(|e| e.to_string())?;
    if me != Path::new(BIN) {
        // a new file under a temporary name: the running program cannot be overwritten in place
        let tmp = format!("{BIN}.new");
        std::fs::copy(&me, &tmp).and_then(|_| std::fs::rename(&tmp, BIN)).map_err(|e| format!("{BIN}: {e}"))?;
        run("chmod", &["755", BIN])?;
        println!("Copied to {BIN}");
    }
    std::fs::write(UNIT, unit(Path::new(BIN), data)).map_err(|e| format!("{UNIT}: {e}"))?;
    run("systemctl", &["daemon-reload"])?;
    run("systemctl", &["enable", "humble"])?;
    run("systemctl", &["restart", "humble"])?;
    let up = (0..100).any(|_| std::net::TcpStream::connect(listen).is_ok() || {
        std::thread::sleep(Duration::from_millis(100));
        false
    });
    if !up {
        return Err(format!("the service does not answer on {listen}; see: journalctl -u humble"));
    }
    println!("Service humble is on ({UNIT}); its log: journalctl -u humble");
    Ok(())
}
fn unit(bin: &Path, data: &Path) -> String {
    format!(
        "[Unit]
Description=humble web analytics
After=network.target

[Service]
ExecStart={} serve --data {}
User=humble
Group=humble
Restart=on-failure
RestartSec=2
UMask=0077
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths={}
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictAddressFamilies=AF_INET AF_INET6
RestrictNamespaces=yes
LockPersonality=yes
MemoryDenyWriteExecute=yes
SystemCallArchitectures=native
CapabilityBoundingSet=

[Install]
WantedBy=multi-user.target
",
        bin.display(), data.display(), data.display()
    )
}

fn new_key(data: &Path) -> Result<(), String> {
    let mut c = Config::load(data)?;
    let k = format!("hb_ow_{}", keys::random_text(40, keys::LETTERS));
    c.owner_sha256 = js::sha256_hex(k.as_bytes());
    c.save(data).map_err(|e| e.to_string())?;
    println!("A new owner key; the old one stops working within a second. It is shown only now:\n  {}", dashboard_link(&c.sites[0], &k));
    Ok(())
}
fn token(a: &Args, w: &[&str]) -> Result<(), String> {
    let data = a.data();
    let c = Config::load(&data)?;
    let keys = keys::Keys::new(&data);
    let now = time::now_us() / 1000;
    match w {
        ["create"] => {
            let s = a.get("scope").unwrap_or("read");
            let scope = keys::parse_scope(&js::J::from(s)).ok_or(format!("--scope {s}: one of {}", keys::SCOPES.join(" | ")))?;
            let t = keys.create(a.get("name").unwrap_or("agent"), scope, now).map_err(|e| e.to_string())?;
            println!("Token {} ({}, scope {}). It is shown only now:\n  {}\n", t.s("id"), t.s("name"), t.s("scope"), t.s("token"));
            println!("Claude Code:\n  claude mcp add --transport http --scope user humble https://{}/_a/api/mcp --header \"Authorization: Bearer {}\"", c.sites[0], t.s("token"));
            println!("Other agents: MCP over HTTP at that address with that header, or https://{}/_a/llms.txt", c.sites[0]);
        }
        ["list"] => {
            for t in keys.list().map_err(|e| e.to_string())? {
                let last = t.get("last_used").and_then(js::J::str).unwrap_or("never");
                println!("{}  {:12} {:20} last used {last}{}", t.s("id"), t.s("scope"), t.s("name"), t.get("revoked").and_then(js::J::str).map_or(String::new(), |r| format!("  REVOKED {r}")));
            }
        }
        ["revoke", id] => {
            if !keys.revoke(id, now).map_err(|e| e.to_string())? {
                return Err(format!("no live token {id} (see `humble token list`)"));
            }
            println!("{id} is revoked");
        }
        _ => return Err("humble token create | list | revoke ID".into()),
    }
    Ok(())
}

/// an empty directory for one test
#[cfg(test)]
pub fn testdir(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("humble-test-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}
