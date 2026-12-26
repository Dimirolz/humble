//! hbrules: what the product decides, once for every target. Pure functions: values in, values out. They touch no storage
//! and no clock, never wait and keep nothing between two calls; the order of things is the business of each target.
//!
//! The only lists of names (agents, bots, referrers, networks) are here too, as tables made at build time: the Wasm module
//! forgets its heap after every call. Only the words that make a User-Agent a bot's are in hbcore, see traffic.rs.
//!
//! `vectors/` holds cases with their answers. `tests/vectors.rs` runs them here, `test/rules-test.ts` through the Wasm.
#![no_std]
#![forbid(unsafe_code)]

extern crate alloc;

mod agents;
pub mod api;
pub mod channels;
pub mod networks;
pub mod text;
pub mod traffic;
