//! hbwasm: hbcore and the rules (hbrules) as a plain Wasm module (wasm32-unknown-unknown, no wasm-bindgen, no std, no
//! imports). The ABI (src/core/wasm.ts is the caller):
//!
//!   p = hb_alloc(n)        a request buffer of n bytes (0 if out of memory); the host writes it
//!   status = hb_call(op, p, n)   0 ok, 1 error ({"error":"Name"} in the reply)
//!   hb_out_ptr(), hb_out_len()   the reply message
//!   hb_reset()             frees everything of the call
//!
//! Memory is a bump allocator that `hb_reset` rewinds: a call's allocations are never freed one by
//! one (only the newest block is resized or popped in place), and linear memory is reused by the
//! next call. Long scans reuse per-day buffers (hbcore::query::ScanBuf, day::Day::decode_into), so
//! the peak is about the request plus one day's decoded columns plus the reply.
//!
//! `unsafe` lives only here: the GlobalAlloc impl and two `impl Sync` (wasm32 without the atomics
//! feature has exactly one thread). The host-written request is a Vec the module handed out, so no
//! raw pointer from the host is ever dereferenced.
#![no_std]

extern crate alloc;

use alloc::vec::Vec;
use core::alloc::{GlobalAlloc, Layout};
use core::cell::{Cell, RefCell};

const PAGE: usize = 65536;

struct Bump {
    /// first byte of the heap (set on the first allocation), next free byte, end of linear memory
    base: Cell<usize>,
    next: Cell<usize>,
    end: Cell<usize>,
    /// start of the newest block, so realloc/dealloc of it work in place
    last: Cell<usize>,
    /// freed blocks by power-of-two size class (the next pointer lives in the block), so a call
    /// that decodes day after day reuses memory instead of growing; hb_reset drops the lists.
    free: [Cell<usize>; 33],
}

// SAFETY: wasm32-unknown-unknown without the atomics feature has one thread.
unsafe impl Sync for Bump {}

const MAX_ALIGN: usize = 16;

/// Size class of a block: blocks of align <= 16 are rounded up to a power of two (at least 16 bytes).
fn class(size: usize) -> Option<usize> {
    let s = size.max(16).checked_next_power_of_two()?;
    Some(s.trailing_zeros() as usize)
}

impl Bump {
    fn grow_to(&self, need: usize) -> bool {
        if need <= self.end.get() {
            return true;
        }
        let pages = (need - self.end.get()).div_ceil(PAGE);
        // grow by at least 1/8 of the current size, to keep the number of grow calls small
        let pages = pages.max(self.end.get() / PAGE / 8);
        if core::arch::wasm32::memory_grow(0, pages) == usize::MAX {
            let exact = (need - self.end.get()).div_ceil(PAGE);
            if core::arch::wasm32::memory_grow(0, exact) == usize::MAX {
                return false;
            }
            self.end.set(self.end.get() + exact * PAGE);
            return true;
        }
        self.end.set(self.end.get() + pages * PAGE);
        true
    }

    fn init(&self) {
        if self.base.get() == 0 {
            // the heap starts at the current end of linear memory (after data and stack)
            let end = core::arch::wasm32::memory_size(0) * PAGE;
            self.base.set(end);
            self.next.set(end);
            self.end.set(end);
        }
    }

    fn reset(&self) {
        self.next.set(self.base.get());
        self.last.set(0);
        for f in &self.free {
            f.set(0);
        }
    }

    fn high_water(&self) -> usize {
        self.end.get()
    }

    fn bump(&self, size: usize, align: usize) -> *mut u8 {
        self.init();
        let start = (self.next.get() + align - 1) & !(align - 1);
        let Some(end) = start.checked_add(size) else { return core::ptr::null_mut() };
        if !self.grow_to(end) {
            return core::ptr::null_mut();
        }
        self.next.set(end);
        self.last.set(start);
        start as *mut u8
    }
}

// SAFETY: every block is fresh memory in [base, end), aligned as requested and disjoint from all
// live blocks (the bump pointer only moves past handed-out blocks, except when the newest block
// itself is freed or resized). A freed block of class c (align <= 16) is exactly 1 << c bytes long and
// 16-aligned, so reusing it for another class-c request is in bounds. `reset` is only called by
// hb_reset when no Rust object of the call is alive (STATE is cleared first).
unsafe impl GlobalAlloc for Bump {
    unsafe fn alloc(&self, l: Layout) -> *mut u8 {
        if l.align() > MAX_ALIGN {
            return self.bump(l.size(), l.align());
        }
        let Some(c) = class(l.size()) else { return core::ptr::null_mut() };
        let head = self.free[c].get();
        if head != 0 {
            // SAFETY: head is a freed class-c block; its first word holds the next free block
            self.free[c].set(unsafe { *(head as *const usize) });
            return head as *mut u8;
        }
        self.bump(1 << c, MAX_ALIGN)
    }

    unsafe fn dealloc(&self, p: *mut u8, l: Layout) {
        if p as usize == self.last.get() {
            self.next.set(self.last.get());
            self.last.set(0);
            return;
        }
        if l.align() > MAX_ALIGN {
            return; // left behind until hb_reset
        }
        if let Some(c) = class(l.size()) {
            // SAFETY: the block is ours, at least 16 bytes and 16-aligned
            unsafe { *(p as *mut usize) = self.free[c].get() };
            self.free[c].set(p as usize);
        }
    }

    unsafe fn realloc(&self, p: *mut u8, l: Layout, new_size: usize) -> *mut u8 {
        if l.align() <= MAX_ALIGN {
            if let (Some(c0), Some(c1)) = (class(l.size()), class(new_size)) {
                if c0 == c1 {
                    return p;
                }
                if p as usize == self.last.get() {
                    let Some(end) = (p as usize).checked_add(1 << c1) else { return core::ptr::null_mut() };
                    if !self.grow_to(end) {
                        return core::ptr::null_mut();
                    }
                    self.next.set(end);
                    return p;
                }
            }
        } else if p as usize == self.last.get() {
            let Some(end) = (p as usize).checked_add(new_size) else { return core::ptr::null_mut() };
            if !self.grow_to(end) {
                return core::ptr::null_mut();
            }
            self.next.set(end);
            return p;
        }
        // SAFETY: as GlobalAlloc's default realloc: a new block, copy, free the old one
        unsafe {
            let n = self.alloc(Layout::from_size_align_unchecked(new_size, l.align()));
            if !n.is_null() {
                core::ptr::copy_nonoverlapping(p, n, l.size().min(new_size));
                self.dealloc(p, l);
            }
            n
        }
    }
}

#[global_allocator]
static ALLOC: Bump = Bump { base: Cell::new(0), next: Cell::new(0), end: Cell::new(0), last: Cell::new(0), free: [const { Cell::new(0) }; 33] };

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

struct State {
    req: Option<Vec<u8>>,
    out: Option<Vec<u8>>,
}

struct Global(RefCell<State>);
// SAFETY: one thread (see Bump).
unsafe impl Sync for Global {}
static STATE: Global = Global(RefCell::new(State { req: None, out: None }));

#[no_mangle]
pub extern "C" fn hb_alloc(n: u32) -> u32 {
    let mut v = Vec::new();
    if v.try_reserve_exact(n as usize).is_err() {
        return 0;
    }
    v.resize(n as usize, 0);
    let p = v.as_ptr() as u32;
    STATE.0.borrow_mut().req = Some(v);
    p
}

#[no_mangle]
pub extern "C" fn hb_call(op: u32, ptr: u32, len: u32) -> u32 {
    // take the request out, so a trap inside the core leaves no RefCell borrowed
    let req = STATE.0.borrow_mut().req.take();
    let (ok, out) = match &req {
        Some(r) if r.as_ptr() as u32 == ptr && len as usize <= r.len() => match hbrules::api::call(op, &r[..len as usize]) {
            Ok(o) => (true, o),
            Err(o) => (false, o),
        },
        _ => (false, hbrules::api::write_msg(b"{\"error\":\"BadMessage\"}", &[])),
    };
    let mut s = STATE.0.borrow_mut();
    s.req = req;
    s.out = Some(out);
    if ok {
        0
    } else {
        1
    }
}

#[no_mangle]
pub extern "C" fn hb_out_ptr() -> u32 {
    STATE.0.borrow().out.as_ref().map_or(0, |o| o.as_ptr() as u32)
}

#[no_mangle]
pub extern "C" fn hb_out_len() -> u32 {
    STATE.0.borrow().out.as_ref().map_or(0, |o| o.len() as u32)
}

#[no_mangle]
pub extern "C" fn hb_reset() {
    let mut s = STATE.0.borrow_mut();
    s.req = None;
    s.out = None;
    drop(s);
    ALLOC.reset();
}

/// Bytes of linear memory the heap has grown to (for measurements; memory never shrinks).
#[no_mangle]
pub extern "C" fn hb_heap_high() -> u32 {
    ALLOC.high_water() as u32
}
