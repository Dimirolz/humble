#![no_main]
#[path = "../../store/tests/common/mod.rs"]
mod common;
#[path = "../../store/tests/fuzzlib/mod.rs"]
mod fuzzlib;
use libfuzzer_sys::fuzz_target;

fuzz_target!(|b: &[u8]| {
    fuzzlib::recover_log_target(b);
});
