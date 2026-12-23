//! hbcore: the humble core (ingest, day column blobs, rollups, query engine) as a
//! `no_std` + `alloc` library. Formats: HBD1 day blobs, HBD2 segments, HBR2 rollups,
//! event records and the JSON of every op.
//!
//! The whole surface is [`api::call`]: one `call(op, request) -> response`, the same for every host
//! (Wasm through the `hbwasm` shim, native in the unit tests).
#![no_std]
#![forbid(unsafe_code)]

extern crate alloc;

pub mod api;
pub mod codec;
pub mod day;
pub mod enc;
pub mod event;
pub mod fx;
pub mod ingest;
pub mod json;
pub mod merge;
pub mod query;
pub mod rollup;
pub mod seg;
pub mod sha256;

/// Every error the core reports; `name()` is the string the host sees.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Error {
    BadEncoding,
    BadMessage,
    BadQuery,
    WrongSiteOrDay,
    UnknownOp,
    OutOfMemory,
    BadPayload,
    UnknownSite,
    Bot,
    NoJs,
    BadSalt,
    // JSON (std.json's names)
    SyntaxError,
    UnexpectedEndOfInput,
    UnexpectedToken,
    MissingField,
    DuplicateField,
    Overflow,
    InvalidCharacter,
    InvalidNumber,
}

impl Error {
    pub fn name(self) -> &'static str {
        match self {
            Error::BadEncoding => "BadEncoding",
            Error::BadMessage => "BadMessage",
            Error::BadQuery => "BadQuery",
            Error::WrongSiteOrDay => "WrongSiteOrDay",
            Error::UnknownOp => "UnknownOp",
            Error::OutOfMemory => "OutOfMemory",
            Error::BadPayload => "BadPayload",
            Error::UnknownSite => "UnknownSite",
            Error::Bot => "Bot",
            Error::NoJs => "NoJs",
            Error::BadSalt => "BadSalt",
            Error::SyntaxError => "SyntaxError",
            Error::UnexpectedEndOfInput => "UnexpectedEndOfInput",
            Error::UnexpectedToken => "UnexpectedToken",
            Error::MissingField => "MissingField",
            Error::DuplicateField => "DuplicateField",
            Error::Overflow => "Overflow",
            Error::InvalidCharacter => "InvalidCharacter",
            Error::InvalidNumber => "InvalidNumber",
        }
    }
}

pub type Result<T> = core::result::Result<T, Error>;
