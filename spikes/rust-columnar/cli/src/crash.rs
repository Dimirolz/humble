//! The crash worker (Go: cmd/crashworker and crashtest/proto.go): ingests and compacts as fast as it
//! can until killed, reporting every acknowledged event on stdout. CRASH_POINT=name:n kills it the
//! n-th time that failpoint is hit.

use crate::gorand::Pcg;
use hstore::event::*;
use hstore::{Event, Options, Store};
use std::io::Write;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

pub const BASE: i64 = 1741392000000000;
pub const DAY: i64 = 86400_000_000;

pub fn first_kept_day() -> i64 {
    day_of(BASE + DAY)
}

/// crashtest.Event: the event with this id.
pub fn event(id: u64, site: &str, old_day: bool) -> Event {
    let mut r = Pcg::new(id, 42);
    let mut e = Event { site: site.to_string(), ..Default::default() };
    e.ts = if old_day { BASE + r.int_n(DAY) } else { BASE + DAY + r.int_n(4 * DAY) };
    e.user[0] = r.int_n(16) as u8;
    e.user[1] = r.int_n(4) as u8;
    if r.int_n(3) == 0 {
        e.stable[0] = 1 + r.int_n(9) as u8;
    }
    e.typ = (r.int_n(8) / 7) as u8;
    e.strs[DIM_PATH] = format!("/e/{id}");
    e.strs[DIM_COUNTRY] = ["US", "DE", ""][r.int_n(3) as usize].to_string();
    if e.typ == TYPE_CUSTOM {
        e.strs[DIM_EVENT_NAME] = "signup".into();
        e.strs[DIM_PROPS] = format!("{{\"plan\":\"p{}\"}}", r.int_n(3));
    }
    e
}

static OUT: Mutex<()> = Mutex::new(());

fn say(line: &str) {
    let _g = OUT.lock().unwrap();
    // One write per line: the pipe survives SIGKILL.
    let mut b = line.as_bytes().to_vec();
    b.push(b'\n');
    let mut o = std::io::stdout().lock();
    if o.write_all(&b).and_then(|_| o.flush()).is_err() {
        std::process::exit(3);
    }
}

fn die(what: &str, e: impl std::fmt::Display) -> ! {
    eprintln!("{what}: {e}");
    std::process::exit(2)
}

pub fn main(args: &[String]) {
    let dir = args[0].clone();
    let base: u64 = args[1].parse().unwrap();
    let spec = std::env::var("CRASH_POINT").unwrap_or_default();
    let (want, at) = match spec.rfind(':') {
        Some(i) => (spec[..i].to_string(), spec[i + 1..].parse::<i64>().unwrap_or(1)),
        None => (String::new(), 0),
    };
    hstore::config::REBUILD_BUFFER_BYTES.store(8 << 10, Ordering::Relaxed); // every rebuild here spills
    let hits = AtomicI64::new(0);
    hstore::fs::set_failpoint(Some(Box::new(move |name: &str| {
        if name == want && hits.fetch_add(1, Ordering::SeqCst) + 1 >= at {
            say(&format!("F {name}"));
            unsafe {
                libc::kill(libc::getpid(), libc::SIGKILL);
            }
            loop {
                std::thread::park();
            }
        }
    })));
    let s = match Store::open(&dir, Options { segment_bytes: 48 << 10, auto_compact_rows: 0, cache_bytes: 8 << 20, ..Default::default() }) {
        Ok(s) => s,
        Err(e) => die("open", e),
    };
    say("O");
    let next = Arc::new(AtomicU64::new(base));
    let append_some = {
        let s = s.clone();
        let next = next.clone();
        move |site: &str, old: bool, n: usize| {
            let mut line = format!("A {site} {}", old as u8);
            let mut evs = Vec::with_capacity(n);
            for _ in 0..n {
                let id = next.fetch_add(1, Ordering::SeqCst) + 1;
                evs.push(event(id, site, old));
                line.push_str(&format!(" {id}"));
            }
            if let Err(e) = s.append(evs) {
                die("append", e);
            }
            say(&line);
        }
    };
    let mut hs = vec![];
    for w in 0..3 {
        let a = append_some.clone();
        hs.push(std::thread::spawn(move || {
            let site = ["a", "b", "a"][w];
            for i in 0usize.. {
                a(site, i % 5 == 0, 1 + i % 60);
            }
        }));
    }
    {
        let a = append_some.clone();
        let s = s.clone();
        hs.push(std::thread::spawn(move || {
            for i in 0usize.. {
                a("doomed", false, 40);
                a("aged", true, 20);
                a("aged", false, 20);
                match i % 12 {
                    5 => {
                        say("I doomed 0");
                        if let Err(e) = s.delete_site("doomed") {
                            die("delete", e);
                        }
                        say("D doomed 0");
                    }
                    11 => {
                        say("I aged 1");
                        if let Err(e) = s.drop_before("aged", first_kept_day()) {
                            die("drop", e);
                        }
                        say("D aged 1");
                    }
                    _ => {}
                }
            }
        }));
    }
    {
        let s = s.clone();
        std::thread::spawn(move || {
            for i in 0usize.. {
                let r = if i % 13 == 7 {
                    s.gc_log().map_err(|e| ("gc", e))
                } else if i % 11 == 3 {
                    s.rebuild().map_err(|e| ("rebuild", e))
                } else {
                    s.compact().map_err(|e| ("compact", e))
                };
                if let Err((w, e)) = r {
                    die(w, e);
                }
                std::thread::sleep(std::time::Duration::from_millis(3));
            }
        });
    }
    for h in hs {
        let _ = h.join();
    }
}
