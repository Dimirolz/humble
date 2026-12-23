//! The whole core as one Wasm module over the tests' in-memory storage: shows that it builds without a host, how large
//! it is and what a request costs. Not a product: ../test/wasm.mjs runs it.
#[path = "../tests/mem/mod.rs"]
mod mem;
use hbapp::env::{Cache, Config, Env, Words};
use hbapp::http::{Client, Req};
use hbapp::js::{sha256_hex, J};
use hbapp::site::Site;
use hbapp::store::Job;
use std::cell::{Cell, OnceCell};

struct World {
    db: mem::Mem,
    cfg: Config,
    cache: Cache,
    calls: Cell<u64>,
}
thread_local! {
    static WORLD: OnceCell<World> = const { OnceCell::new() };
    static OUT: Cell<Vec<u8>> = const { Cell::new(Vec::new()) };
}
const WORDS: Words = Words { token: "", owner_key: "", log: "" };

fn call(q: &J) -> Vec<u8> {
    WORLD.with(|w| {
        let w = w.get_or_init(|| World {
            db: mem::Mem::default(), cache: Cache::new(16 << 20), calls: Cell::new(0),
            cfg: Config { sites: vec!["a.test".into()], tz: "Europe/Berlin".into(), public: false, owner_sha256: sha256_hex(b"key"), url_params: vec![] },
        });
        let now = q.i("now");
        w.db.now.set(now);
        w.calls.set(w.calls.get() + 1);
        let mut seed = [0; 32];
        seed[..8].copy_from_slice(&w.calls.get().to_le_bytes());
        if q.b("cold") {
            w.cache.clear();
        }
        let mut e = Env::new(now, seed, &w.cfg, &w.cache, &WORDS, &|_| {});
        e.test = true;
        let e = &e;
        if q.b("tick") {
            let r = Job::new(|io| async move { Site { host: "a.test".into(), env: e, io: &io }.tick(now, true).await }).drive(&w.db);
            return match r {
                Ok(Some((what, _))) => what.into(),
                Ok(None) => vec![],
                Err(e) => format!("error: {e}").into_bytes(),
            };
        }
        let headers = vec![("authorization".into(), "Bearer key".into()), ("user-agent".into(), q.s("ua").into()), ("x-test-time".into(), now.to_string())];
        let r = Req { method: q.s("method").into(), path: q.s("path").into(), query: String::new(), headers, body: q.s("body").into(), origin: "http://a.test".into(), client: Client { ip: q.s("ip").into(), country: "DE".into(), ..Client::default() } };
        hbapp::api::handle(e, &r).drive(&w.db).body
    })
}
/// room for n bytes of the request
#[no_mangle]
pub extern "C" fn room(n: usize) -> *mut u8 {
    let mut v = vec![0; n];
    let p = v.as_mut_ptr();
    OUT.set(v);
    p
}
/// takes the request from the room, puts the answer there; its length
#[no_mangle]
pub extern "C" fn request() -> usize {
    let r = call(&J::parse(&OUT.take()).unwrap_or(J::Null));
    let n = r.len();
    OUT.set(r);
    n
}
#[no_mangle]
pub extern "C" fn answer() -> *const u8 {
    let v = OUT.take();
    let p = v.as_ptr();
    OUT.set(v);
    p
}
