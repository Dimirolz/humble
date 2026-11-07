#![no_main]
#[path = "../../store/tests/common/mod.rs"]
mod common;
#[path = "../../store/tests/fuzzlib/mod.rs"]
mod fuzzlib;
use libfuzzer_sys::fuzz_target;

use std::sync::OnceLock;

// Input: [codec index][section u16 LE][section bytes]; the golden part of that codec is the container.
static FILES: OnceLock<Vec<Vec<u8>>> = OnceLock::new();

fuzz_target!(|b: &[u8]| {
    if b.len() < 3 {
        return;
    }
    let files = FILES.get_or_init(|| [hstore::Codec::FixedZstd, hstore::Codec::Packed, hstore::Codec::PackedZstd].map(fuzzlib::golden_part).to_vec());
    let sec = u16::from_le_bytes([b[1], b[2]]);
    fuzzlib::part_sections_v3(&files[b[0] as usize % 3], sec, &b[3..]);
});
