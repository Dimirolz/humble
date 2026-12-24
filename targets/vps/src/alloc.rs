//! The program's memory: a small cache of free blocks for every thread, dlmalloc behind it, and the system for big blocks.
//!
//! dlmalloc needs one lock around it, and with it alone the threads mostly wait for that lock. So a thread takes a block
//! from its own list and puts it back there, without a lock. Only when a list is empty or too long does it call dlmalloc,
//! for many blocks at once. A block goes to the list of the thread that frees it, whichever thread allocated it.
//!
//! dlmalloc can return only free memory at the end of its heap, and one small block in use there prevents it. A big
//! block is therefore a mapping of its own and returns to the system as soon as it is freed.
use dlmalloc::Dlmalloc;
use std::alloc::{GlobalAlloc, Layout};
use std::cell::Cell;
use std::marker::PhantomPinned;
use std::ptr::null_mut;
use std::sync::{Mutex, MutexGuard};

pub struct Cached;

/// Up to this size a block comes from a list,
const SMALL: usize = 32 << 10;
/// from this size on it is a mapping of its own.
const BIG: usize = 64 << 10;
/// Lists: one for every 16 bytes up to 1 KB, then four for every doubling.
const LISTS: usize = 64 + 4 * 5;
/// Every block is aligned to this. More than that: no list.
const ALIGN: usize = 16;

/// Whoever frees a block says how big it is, so it needs no header: the size alone tells the list.
#[inline(always)]
fn list_of(l: Layout) -> Option<usize> {
    let size = l.size().max(1);
    if size > SMALL || l.align() > ALIGN {
        None
    } else if size <= 1024 {
        Some((size - 1) / 16)
    } else {
        let doubling = (size - 1).ilog2() as usize; // 10 for 1025..=2048
        Some(64 + (doubling - 10) * 4 + ((size - 1) >> (doubling - 2)) - 4)
    }
}
/// How big the blocks of a list are.
#[inline(always)]
const fn size_of_list(i: usize) -> usize {
    if i < 64 { (i + 1) * 16 } else { ((i - 64) % 4 + 5) << (8 + (i - 64) / 4) }
}
/// How many blocks move between a list and dlmalloc at once: 64, but not more than 32 KB.
const fn batch(size: usize) -> usize {
    let n = (32 << 10) / size;
    if n > 64 { 64 } else if n < 1 { 1 } else { n }
}
fn is_big(l: Layout) -> bool {
    l.size() >= BIG && l.align() <= 4096
}

/// Memory from the system, zeroed.
fn map(size: usize) -> *mut u8 {
    let p = unsafe { libc::mmap(null_mut(), size, libc::PROT_READ | libc::PROT_WRITE, libc::MAP_PRIVATE | libc::MAP_ANONYMOUS, -1, 0) };
    if p == libc::MAP_FAILED { null_mut() } else { p.cast() }
}

/// Where dlmalloc gets its memory. dlmalloc holds pointers into itself; PhantomPinned keeps the compiler from assuming that
/// a `&mut` to it is the only way to its fields.
struct System(PhantomPinned);
unsafe impl dlmalloc::Allocator for System {
    fn alloc(&self, size: usize) -> (*mut u8, usize, u32) {
        (map(size), size, 0)
    }
    fn remap(&self, _: *mut u8, _: usize, _: usize, _: bool) -> *mut u8 {
        null_mut() // only for blocks with their own mapping, and those are ours
    }
    fn free_part(&self, p: *mut u8, old: usize, new: usize) -> bool {
        self.free(p.wrapping_add(new), old - new)
    }
    fn free(&self, p: *mut u8, size: usize) -> bool {
        unsafe { libc::munmap(p.cast(), size) == 0 }
    }
    fn can_release_part(&self, _: u32) -> bool {
        true
    }
    fn allocates_zeros(&self) -> bool {
        true
    }
    fn page_size(&self) -> usize {
        4096
    }
}
/// On Linux std's Mutex is one number in place: it takes no memory itself.
static HEAP: Mutex<Dlmalloc<System>> = Mutex::new(Dlmalloc::new_with_allocator(System(PhantomPinned)));
fn heap() -> MutexGuard<'static, Dlmalloc<System>> {
    HEAP.lock().unwrap_or_else(|e| e.into_inner())
}

/// A thread's lists: the first block of each, and how many there are. A free block holds the address of the next one.
struct Cache {
    first: [Cell<*mut u8>; LISTS],
    len: [Cell<usize>; LISTS],
}
thread_local! {
    static CACHE: Cache = const { Cache { first: [const { Cell::new(null_mut()) }; LISTS], len: [const { Cell::new(0) }; LISTS] } };
}

// SAFETY of the lists: a block in a list is free, belongs to this thread alone, and has at least 16 bytes, aligned to 16.
impl Cache {
    #[inline(always)]
    fn pop(&self, i: usize) -> *mut u8 {
        let p = self.first[i].get();
        if !p.is_null() {
            self.first[i].set(unsafe { *p.cast::<*mut u8>() });
            self.len[i].set(self.len[i].get() - 1);
        }
        p
    }
    #[inline(always)]
    fn push(&self, i: usize, p: *mut u8) {
        unsafe { *p.cast::<*mut u8>() = self.first[i].get() };
        self.first[i].set(p);
        self.len[i].set(self.len[i].get() + 1);
    }
    /// One block for the caller and the rest of a batch for the list.
    #[cold]
    fn fetch(&self, i: usize) -> *mut u8 {
        let (size, mut heap) = (size_of_list(i), heap());
        for _ in 1..batch(size) {
            let p = unsafe { heap.malloc(size, ALIGN) };
            if p.is_null() {
                break;
            }
            self.push(i, p);
        }
        unsafe { heap.malloc(size, ALIGN) }
    }
    #[cold]
    fn give_back(&self, i: usize, n: usize) {
        let mut heap = heap();
        for _ in 0..n {
            unsafe { heap.free(self.pop(i), size_of_list(i), ALIGN) };
        }
    }
}
/// A thread that ends gives its blocks back. What it frees after that goes to dlmalloc directly.
impl Drop for Cache {
    fn drop(&mut self) {
        for i in 0..LISTS {
            self.give_back(i, self.len[i].get());
        }
    }
}

// SAFETY: the caller gives a block back with the layout it was taken with, so it goes back the way it came.
unsafe impl GlobalAlloc for Cached {
    #[inline]
    unsafe fn alloc(&self, l: Layout) -> *mut u8 {
        let Some(i) = list_of(l) else { return if is_big(l) { map(l.size()) } else { heap().malloc(l.size(), l.align()) } };
        let cached = CACHE.try_with(|c| {
            let p = c.pop(i);
            if p.is_null() { c.fetch(i) } else { p }
        });
        cached.unwrap_or_else(|_| heap().malloc(size_of_list(i), ALIGN))
    }
    #[inline]
    unsafe fn dealloc(&self, p: *mut u8, l: Layout) {
        let Some(i) = list_of(l) else {
            if is_big(l) {
                libc::munmap(p.cast(), l.size());
            } else {
                heap().free(p, l.size(), l.align());
            }
            return;
        };
        let cached = CACHE.try_with(|c| {
            c.push(i, p);
            let n = batch(size_of_list(i));
            if c.len[i].get() > 2 * n {
                c.give_back(i, n);
            }
        });
        if cached.is_err() {
            heap().free(p, size_of_list(i), ALIGN);
        }
    }
    unsafe fn alloc_zeroed(&self, l: Layout) -> *mut u8 {
        let p = self.alloc(l);
        if !p.is_null() && !is_big(l) {
            p.write_bytes(0, l.size());
        }
        p
    }
    unsafe fn realloc(&self, p: *mut u8, l: Layout, size: usize) -> *mut u8 {
        let new = Layout::from_size_align_unchecked(size, l.align());
        match (list_of(l), list_of(new)) {
            (Some(a), Some(b)) if a == b => return p,
            (None, None) if is_big(l) && is_big(new) => {
                // the system moves pages without copying them
                let q = libc::mremap(p.cast(), l.size(), size, libc::MREMAP_MAYMOVE);
                return if q == libc::MAP_FAILED { null_mut() } else { q.cast() };
            }
            (None, None) if !is_big(l) && !is_big(new) => return heap().realloc(p, l.size(), l.align(), size),
            _ => {}
        }
        let q = self.alloc(new);
        if !q.is_null() {
            p.copy_to_nonoverlapping(q, l.size().min(size));
            self.dealloc(p, l);
        }
        q
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_size_has_the_right_list() {
        for size in 0..=SMALL {
            let i = list_of(Layout::from_size_align(size, 1).unwrap()).unwrap();
            assert!(size_of_list(i) >= size && size_of_list(i) % ALIGN == 0, "{size}");
            assert!(i == 0 || size_of_list(i - 1) < size, "{size}: the list before is enough");
        }
        assert_eq!(size_of_list(LISTS - 1), SMALL);
        assert!(list_of(Layout::from_size_align(SMALL + 1, 1).unwrap()).is_none() && list_of(Layout::from_size_align(8, 32).unwrap()).is_none());
    }

    /// Miri is slow: there only some bytes of a block are looked at.
    const EVERY: usize = if cfg!(miri) { 499 } else { 1 };

    /// A block and the number written all over it.
    struct Block(*mut u8, Layout, u64);
    unsafe impl Send for Block {}
    impl Block {
        fn new(size: usize, align: usize, mark: u64, zeroed: bool) -> Block {
            let l = Layout::from_size_align(size, align).unwrap();
            let p = unsafe { if zeroed { Cached.alloc_zeroed(l) } else { Cached.alloc(l) } };
            assert!(!p.is_null() && p as usize % align == 0);
            assert!(!zeroed || (0..size).step_by(EVERY).all(|i| unsafe { p.add(i).read() } == 0), "{l:?} is not zeroed");
            let b = Block(p, l, mark);
            b.fill();
            b
        }
        fn byte(&self, at: usize) -> u8 {
            (self.2 >> (at % 8 * 8)) as u8
        }
        fn fill(&self) {
            (0..self.1.size()).step_by(EVERY).for_each(|i| unsafe { self.0.add(i).write(self.byte(i)) });
        }
        fn check(&self, size: usize) {
            (0..size).step_by(EVERY).for_each(|i| assert_eq!(unsafe { self.0.add(i).read() }, self.byte(i), "{:?} at {i}: somebody else wrote here", self.1));
        }
        fn grow(mut self, size: usize) -> Block {
            let kept = self.1.size().min(size);
            self.0 = unsafe { Cached.realloc(self.0, self.1, size) };
            assert!(!self.0.is_null() && self.0 as usize % self.1.align() == 0);
            self.check(kept);
            self.1 = Layout::from_size_align(size, self.1.align()).unwrap();
            self.fill();
            self
        }
        fn free(self) {
            self.check(self.1.size());
            unsafe { Cached.dealloc(self.0, self.1) };
        }
    }
    /// It frees its blocks, and takes new ones, while its thread ends: maybe after the cache is gone.
    struct AtTheEnd(Cell<Vec<Block>>);
    impl Drop for AtTheEnd {
        fn drop(&mut self) {
            self.0.take().into_iter().for_each(Block::free);
            (1..40).for_each(|i| Block::new(i * 50, 8, i as u64, false).free());
        }
    }
    thread_local! {
        static LATE: AtTheEnd = const { AtTheEnd(Cell::new(vec![])) };
    }

    /// Threads take, grow, hand over and free blocks of all kinds, and end again and again. No block may be
    /// overwritten by a thread that does not own it.
    #[test]
    fn many_threads_share_the_memory() {
        let (steps, rounds, most) = if cfg!(miri) { (50, 2, 5000) } else { (4000, 8, 300_000) };
        let table: Vec<Mutex<Vec<Block>>> = (0..4).map(|_| Mutex::new(vec![])).collect();
        let work = |seed: u64| {
            let mut x = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
            let mut any = |n: usize| {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                (x >> 12) as usize % n
            };
            let mut mine = vec![];
            for step in 0..steps {
                let size = 1 + match any(20) { 0 => BIG + any(most), 1..=3 => any(most.min(60_000)), 4..=7 => any(5000), _ => any(300) };
                match any(8) {
                    0..=2 => mine.push(Block::new(size, [1, 8, 16, 64, 4096][any(5)], seed << 32 | step, any(3) == 0)),
                    3 if !mine.is_empty() => { let b = mine.swap_remove(any(mine.len())); mine.push(b.grow(size)) }
                    4 if !mine.is_empty() => table[any(4)].lock().unwrap().push(mine.swap_remove(any(mine.len()))),
                    5 => { let b = table[any(4)].lock().unwrap().pop(); b.into_iter().for_each(Block::free) }
                    6 if !mine.is_empty() => mine.swap_remove(any(mine.len())).free(),
                    _ => {}
                }
            }
            LATE.with(|l| l.0.set(mine));
        };
        for round in 0..rounds {
            std::thread::scope(|s| {
                // joined one by one: the end of the scope does not wait for what a thread does while it ends
                let all: Vec<_> = (0..6).map(|t| s.spawn(move || work(round * 6 + t + 1))).collect();
                all.into_iter().for_each(|t| t.join().unwrap());
            });
        }
        table.into_iter().for_each(|t| t.into_inner().unwrap().into_iter().for_each(Block::free));
    }
}
