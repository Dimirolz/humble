//! The channel list from the answers by referrer host and by utm_medium; what a channel is says hbrules.
use crate::js::cmp16;
use crate::v1::{Row, M};
use hbrules::channels::{of_host, of_medium};

/// The channel list, and each channel's parts (referrer hosts and mediums), by visitors, then name.
pub fn rows(totals: &M, hosts: &[Row], mediums: &[Row]) -> (Vec<Row>, Vec<(&'static str, Vec<Row>)>) {
    let mut sum: Vec<Row> = Vec::new();
    let mut parts: Vec<(&'static str, Vec<Row>)> = Vec::new();
    let mut all = M::default();
    let tagged = mediums.iter().map(|r| (of_medium(&r.key), r, "utm_medium")).chain(hosts.iter().map(|r| (of_host(&r.key), r, "ref_host")));
    for (c, r, dim) in tagged.filter(|x| !x.1.key.is_empty()) {
        let i = parts.iter().position(|p| p.0 == c).unwrap_or_else(|| {
            parts.push((c, Vec::new()));
            sum.push(Row { key: c.into(), ..Row::default() });
            parts.len() - 1
        });
        sum[i].m.add3(&r.m);
        all.add3(&r.m);
        parts[i].1.push(Row { dim: Some(dim), ..r.clone() });
    }
    let direct = M { visitors: (totals.visitors - all.visitors).max(0), pageviews: (totals.pageviews - all.pageviews).max(0), events: (totals.events - all.events).max(0), ..M::default() };
    if direct != M::default() {
        sum.push(Row { key: "Direct".into(), m: direct, ..Row::default() });
    }
    let by = |a: &Row, b: &Row| b.m.visitors.cmp(&a.m.visitors).then_with(|| cmp16(&a.key, &b.key));
    sum.sort_by(by);
    parts.iter_mut().for_each(|p| p.1.sort_by(by));
    (sum, parts)
}
