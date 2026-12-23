//! What the host passes in with every call: the time, randomness, the settings, optional memory.
use crate::crew::{Alone, Crew};
use crate::js::{sha256, sha256_hex};
use std::any::Any;
use std::cell::Cell;
use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex, MutexGuard};

#[derive(Clone, Debug, PartialEq)]
pub struct Config {
    /// the first is the default
    pub sites: Vec<String>,
    pub tz: String,
    /// the dashboard and its totals need no key
    pub public: bool,
    pub owner_sha256: String,
    /// query parameters kept in the stored path
    pub url_params: Vec<String>,
}
impl Config {
    pub fn owner(&self, key: &str) -> bool {
        !key.is_empty() && sha256_hex(key.as_bytes()) == self.owner_sha256
    }
}
pub fn valid_site(s: &str) -> bool {
    !s.is_empty() && s.len() <= 253 && s.split('.').all(|l| !l.is_empty() && l.len() <= 63 && l.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-'))
}

/// The few words in answers that differ between targets.
pub struct Words {
    /// the command that manages tokens
    pub token: &'static str,
    /// where the owner's key is
    pub owner_key: &'static str,
    /// where an error's details are
    pub log: &'static str,
}
#[derive(Clone, Copy)]
pub struct Tuning {
    /// replaced objects stay this long (µs), for reads that still hold the older list
    pub grace: i64,
    /// the most events of one segment
    pub segment: i64,
    /// a question gets one thread for this many stored bytes: below it, starting one costs more than it saves
    pub grain: usize,
}
impl Default for Tuning {
    fn default() -> Tuning {
        Tuning { grace: 15 * 60_000_000, segment: 50_000, grain: 128 << 10 }
    }
}

pub struct Env<'a> {
    /// µs since 1970
    pub now: i64,
    pub cfg: &'a Config,
    pub cache: &'a Cache,
    /// threads that may help with a question
    pub crew: &'a dyn Crew,
    pub words: &'a Words,
    pub tuning: Tuning,
    /// tests only: ?now=, "now" in bodies and /api/test/*
    pub test: bool,
    pub log: &'a dyn Fn(&str),
    seed: [u8; 32],
    drawn: Cell<u64>,
}
impl<'a> Env<'a> {
    /// `seed`: fresh from the system's random source for every call
    pub fn new(now: i64, seed: [u8; 32], cfg: &'a Config, cache: &'a Cache, words: &'a Words, log: &'a dyn Fn(&str)) -> Env<'a> {
        Env { now, cfg, cache, crew: &Alone, words, tuning: Tuning::default(), test: false, log, seed, drawn: Cell::new(0) }
    }
    pub fn random(&self) -> [u8; 32] {
        let n = self.drawn.replace(self.drawn.get() + 1);
        sha256(&[&self.seed[..], &n.to_le_bytes()].concat())
    }
    /// n random characters of an alphabet, without modulo bias
    pub fn random_text(&self, n: usize, alphabet: &[u8]) -> String {
        let top = 256 / alphabet.len() * alphabet.len();
        let mut s = String::new();
        while s.len() < n {
            s.extend(self.random().into_iter().filter(|b| (*b as usize) < top).map(|b| alphabet[b as usize % alphabet.len()] as char).take(n - s.len()));
        }
        s
    }
}

type Item = Arc<dyn Any + Send + Sync>;
/// Things worked out from stored bytes that never change, under names that never mean anything else. So any host may
/// keep it as long as it likes, share it between requests, or start every request with an empty one.
pub struct Cache {
    max: usize,
    m: Mutex<Lru>,
}
#[derive(Default)]
struct Lru {
    m: HashMap<String, (Item, usize, u64)>,
    by_use: BTreeMap<u64, String>,
    clock: u64,
    bytes: usize,
}
impl Cache {
    pub fn new(max: usize) -> Cache {
        Cache { max, m: Mutex::default() }
    }
    fn lock(&self) -> MutexGuard<'_, Lru> {
        self.m.lock().unwrap_or_else(|e| e.into_inner())
    }
    pub fn clear(&self) {
        *self.lock() = Lru::default();
    }
    pub fn get<T: Any + Send + Sync>(&self, k: &str) -> Option<Arc<T>> {
        let c = &mut *self.lock();
        let (v, _, at) = c.m.get_mut(k)?;
        let key = c.by_use.remove(at)?;
        c.clock += 1;
        *at = c.clock;
        c.by_use.insert(c.clock, key);
        v.clone().downcast().ok()
    }
    /// `size`: about how many bytes it takes; the newest one always stays
    pub fn put<T: Any + Send + Sync>(&self, k: String, v: Arc<T>, size: usize) {
        let c = &mut *self.lock();
        let size = size + 2 * k.len() + 150;
        c.clock += 1;
        c.bytes += size;
        c.by_use.insert(c.clock, k.clone());
        if let Some((_, old, at)) = c.m.insert(k, (v, size, c.clock)) {
            c.by_use.remove(&at);
            c.bytes -= old;
        }
        while c.bytes > self.max && c.m.len() > 1 {
            let Some((_, k)) = c.by_use.pop_first() else { break };
            if let Some((_, n, _)) = c.m.remove(&k) {
                c.bytes -= n;
            }
        }
    }
}
