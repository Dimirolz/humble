//! Work that several threads may do at once. The core says what the pieces are and how many threads they are worth; the
//! host provides the threads. Without any the pieces are done one after the other.
use crate::core::{Res, E};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

pub trait Crew: Sync {
    /// How many threads are available now, including the caller's. The work is cut for that many: a single thread doing
    /// all slices of a day would decode the day once per slice.
    fn size(&self) -> usize;
    /// Calls `work` on this thread and, at the same time, on up to `most - 1` others; returns when all are done.
    /// Fewer than `most` is always allowed.
    fn all(&self, most: usize, work: &(dyn Fn() + Sync));
}
/// no other threads
pub struct Alone;
impl Crew for Alone {
    fn size(&self) -> usize {
        1
    }
    fn all(&self, _: usize, work: &(dyn Fn() + Sync)) {
        work()
    }
}

/// Does the pieces 0..n. Each thread takes the next piece from a shared counter and adds its result to a sum of its own
/// (`new`), so the threads do not wait for each other. Returns the sums. Which thread does which piece is not fixed, so
/// the caller's result must not depend on it.
pub fn split<S: Send>(crew: &dyn Crew, most: usize, n: usize, new: impl Fn() -> S + Sync, add: impl Fn(usize, &mut S) -> Res<()> + Sync) -> Res<Vec<S>> {
    let next = AtomicUsize::new(0);
    let done: Mutex<(Vec<S>, Option<(usize, E)>)> = Mutex::new((Vec::new(), None));
    crew.all(most.min(n), &|| {
        let (mut sum, mut bad) = (new(), None);
        loop {
            let i = next.fetch_add(1, Ordering::Relaxed);
            if i >= n {
                break;
            }
            if let Err(e) = add(i, &mut sum) {
                bad = Some((i, e));
                break;
            }
        }
        let mut d = done.lock().unwrap();
        d.0.push(sum);
        // of several errors the one that would have come first
        if bad.as_ref().is_some_and(|b| d.1.as_ref().is_none_or(|e| b.0 < e.0)) {
            d.1 = bad;
        }
    });
    match done.into_inner().unwrap() {
        (_, Some((_, e))) => Err(e),
        (sums, None) => Ok(sums),
    }
}
