//! The product without a host. A target (targets/vps is one) turns HTTP into `http::Req`, runs the storage operations a
//! `store::Job` asks for, and calls the compaction from time to time. See docs/TARGETS.md.
#![forbid(unsafe_code)]
mod agentq;
pub mod api;
mod channels;
mod core;
pub mod crew;
mod engine;
pub mod env;
pub mod http;
pub mod js;
pub mod keys;
mod mcp;
mod notes;
mod raw;
mod serve;
mod side;
pub mod site;
pub mod store;
pub mod time;
mod traffic;
mod v1;

pub use crate::core::{Res, E};
pub use raw::{crc32, gzip};
