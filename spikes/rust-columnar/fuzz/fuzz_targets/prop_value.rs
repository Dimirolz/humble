#![no_main]
#[path = "../../store/tests/common/mod.rs"]
mod common;
#[path = "../../store/tests/fuzzlib/mod.rs"]
mod fuzzlib;
use libfuzzer_sys::fuzz_target;

// Input: [key length][key][properties].
fuzz_target!(|b: &[u8]| {
    if b.is_empty() {
        return;
    }
    let k = (b[0] as usize).min(b.len() - 1);
    fuzzlib::prop_value_target(&b[1 + k..], &String::from_utf8_lossy(&b[1..1 + k]));
});
