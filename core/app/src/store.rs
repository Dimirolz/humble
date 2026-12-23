//! What this crate needs from its host: one narrow storage interface, asked in batches.
//!
//! It must hold for one long-lived process with a disk, for a Durable Object, and for stateless functions over a remote
//! database, where several instances run at once and every batch is a round trip. So the core never assumes that it is
//! the only writer, that memory survives between two requests, or that many small reads are cheap.
//!
//! Each site has a log (what came in), a manifest (which immutable objects count, and up to which log record), and
//! objects. Beside them are a few small documents with a version each: keys, notes, the daily salts.
use std::cell::RefCell;
use std::future::Future;
use std::pin::Pin;
use std::rc::Rc;
use std::sync::Arc;
use std::task::{Context, Poll, Waker};

/// Names one content of a document or a manifest for ever: the same version, the same bytes.
pub type Ver = String;

/// A record on its way into a site's log.
#[derive(Clone, Debug, PartialEq)]
pub struct NewRec {
    pub kind: u8,
    pub data: Vec<u8>,
    pub rule: Rule,
}
/// What a store may save itself, if it can. Ignoring a rule is always right.
#[derive(Clone, Debug, PartialEq)]
pub enum Rule {
    Keep,
    /// a counter: a JSON list that ends in 1. Equal ones may be stored as one that ends in their number (`summed`)
    Count,
    /// says nothing new, and may be left out, if the last record with this key had the same data
    Last(String),
}
/// A record of the log. Ids grow; gaps are fine.
#[derive(Clone, Debug, PartialEq)]
pub struct Rec {
    pub id: i64,
    pub kind: u8,
    pub data: Vec<u8>,
}
/// `n` equal counters as one
pub fn summed(data: &[u8], n: u32) -> Vec<u8> {
    let mut v = data.strip_suffix(b"1]").expect("a counter ends in 1").to_vec();
    v.extend_from_slice(format!("{n}]").as_bytes());
    v
}

/// One storage operation. Those of one batch do not depend on each other and may run in any order or at once.
#[derive(Clone, Debug)]
pub enum Op {
    /// The site's manifest and every log record after its position, as of one moment.
    /// A record may be seen only when all with smaller ids can be: a commit forgets everything up to a position.
    Snapshot { site: String },
    /// Adds records, all or none. `durable`: answer when they are safe; else within about a second is fine.
    Append { site: String, recs: Vec<NewRec>, durable: bool },
    /// If the manifest still has the version `expect` (None: there is none), replaces it and forgets the log up to
    /// `log_pos`, both or neither. An error must mean "perhaps": the caller then assumes nothing.
    Commit { site: String, expect: Option<Ver>, manifest: Vec<u8>, log_pos: i64 },
    /// A document, if it is there.
    Doc { key: String },
    /// If the document still has the version `expect` (None: it is not there), replaces it.
    Swap { key: String, expect: Option<Ver>, data: Vec<u8> },
    /// Byte ranges (offset, length) of an object; no ranges: all of it.
    Read { key: String, ranges: Vec<(u32, u32)> },
    /// Stores a new object. Its name was never used before and it never changes.
    Put { key: String, data: Vec<u8> },
    /// Objects or documents; missing ones are fine. `secret`: past recovery, as far as the medium allows.
    Delete { keys: Vec<String>, secret: bool },
    /// Everything stored whose name starts so.
    List { prefix: String },
}
#[derive(Clone, Debug)]
pub enum Reply {
    Snapshot(Snapshot),
    Doc(Option<(Ver, Arc<[u8]>)>),
    /// Commit and Swap: false: somebody else was first, nothing changed
    Swapped(bool),
    Bytes(Vec<Vec<u8>>),
    List(Vec<Entry>),
    /// Append, Put, Delete
    Done,
}
#[derive(Clone, Debug, Default)]
pub struct Snapshot {
    pub manifest: Option<(Ver, Arc<[u8]>)>,
    pub tail: Vec<Arc<Rec>>,
    /// when the first record of the tail came in, µs
    pub since: i64,
}
#[derive(Clone, Debug)]
pub struct Entry {
    pub key: String,
    pub size: u64,
    /// µs since it was stored
    pub age: i64,
}
/// one answer per operation, in order
pub type Replies = Vec<Result<Reply, String>>;

/// The interface for a host that can wait for its storage. A host that cannot (JavaScript) steps the job itself.
pub trait Store {
    fn run(&self, ops: Vec<Op>) -> Replies;
}

/// The way from inside a job to its host.
#[derive(Clone, Default)]
pub struct Io(Rc<RefCell<(Option<Vec<Op>>, Option<Replies>)>>);
struct Wait<'a>(&'a Io);
impl Future for Wait<'_> {
    type Output = Replies;
    fn poll(self: Pin<&mut Self>, _: &mut Context) -> Poll<Replies> {
        self.0 .0.borrow_mut().1.take().map_or(Poll::Pending, Poll::Ready)
    }
}
impl Io {
    pub async fn batch(&self, ops: Vec<Op>) -> Replies {
        if ops.is_empty() {
            return vec![];
        }
        *self.0.borrow_mut() = (Some(ops), None);
        Wait(self).await
    }
    pub async fn one(&self, op: Op) -> Result<Reply, String> {
        self.batch(vec![op]).await.pop().unwrap_or_else(|| Err("no answer from the storage".into()))
    }
}

/// A request or a compaction step in progress: a value that asks for a batch of operations, then goes on with the
/// answers. No runtime: `step` is the whole contract.
pub struct Job<'a, T> {
    io: Io,
    run: Pin<Box<dyn Future<Output = T> + 'a>>,
}
pub enum Step<T> {
    Need(Vec<Op>),
    Done(T),
}
impl<'a, T> Job<'a, T> {
    pub fn new<F: Future<Output = T> + 'a>(f: impl FnOnce(Io) -> F) -> Job<'a, T> {
        let io = Io::default();
        Job { run: Box::pin(f(io.clone())), io }
    }
    /// `replies`: the answers to the operations of the step before; empty at first
    pub fn step(&mut self, replies: Replies) -> Step<T> {
        self.io.0.borrow_mut().1 = Some(replies);
        match self.run.as_mut().poll(&mut Context::from_waker(Waker::noop())) {
            Poll::Ready(t) => Step::Done(t),
            Poll::Pending => Step::Need(self.io.0.borrow_mut().0.take().expect("a job waits only for storage")),
        }
    }
    pub fn drive(mut self, s: &(impl Store + ?Sized)) -> T {
        let mut r = vec![];
        loop {
            match self.step(r) {
                Step::Need(ops) => r = s.run(ops),
                Step::Done(t) => return t,
            }
        }
    }
}
