//! Every case of `vectors/` through the ops, as the Worker calls them. One line is {"about": .., "req": .., "res": ..};
//! the answers were recorded from the code each target had before it used this crate.
use hbcore::api::{parse_msg, write_msg};

#[test]
fn the_recorded_answers() {
    let files = [(20, include_str!("../vectors/traffic.jsonl")), (21, include_str!("../vectors/channels.jsonl")), (22, include_str!("../vectors/labels.jsonl"))];
    let mut wrong = Vec::new();
    for (op, text) in files {
        for line in text.lines() {
            // a quote inside a JSON string is escaped, so these can only be the fields
            let (about, rest) = line.split_once(r#","req":"#).unwrap();
            let (req, res) = rest.strip_suffix('}').unwrap().split_once(r#","res":"#).unwrap();
            let got = hbrules::api::call(op, &write_msg(req.as_bytes(), &[])).unwrap_or_else(|e| e);
            let got = std::str::from_utf8(parse_msg(&got).unwrap().json).unwrap();
            if got != res {
                wrong.push(format!("{about}\n  want {res}\n  got  {got}"));
            }
        }
    }
    assert!(wrong.is_empty(), "{} wrong:\n{}", wrong.len(), wrong.join("\n"));
}
