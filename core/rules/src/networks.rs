//! Networks whose hits are bots by their number (ASN) alone.

/// hyperscaler clouds: where headless browsers run at scale, and where (measured) almost no VPN exits
pub const CLOUD: &[u32] = &[
    16509, 14618, 8987, // Amazon AWS
    396982, // Google Cloud (not 15169: Google's own network)
    8075, // Microsoft Azure (also Microsoft's corporate egress, Windows 365: a known small false positive)
    31898, // Oracle Cloud
    45102, 37963, // Alibaba Cloud
    132203, 45090, // Tencent Cloud
    136907, 55990, // Huawei Cloud
];
/// VPS and dedicated hosting: bots too, but also 40-60% of commercial VPN exits and nearly every self-hosted VPN (Outline,
/// Amnezia, WireGuard on a VPS). Only in the mode "strict".
pub const HOSTING: &[u32] = &[
    14061, // DigitalOcean
    63949, // Akamai/Linode
    20473, // Vultr
    24940, 213230, // Hetzner
    16276, // OVH
    12876, // Scaleway
    51167, // Contabo
    60781, 28753, 16265, 30633, // Leaseweb
    8560, // IONOS
    47583, // Hostinger
    9009, // M247
    60068, 212238, // Datacamp / CDN77
    40676, // Psychz
    8100, // QuadraNet
    36352, // ColoCrossing
    54290, // Hostwinds
    36007, // Kamatera
    199524, // G-Core Labs
    49505, // Selectel
    9123, // Timeweb
    210644, // Aeza
    29802, // Hivelocity
    7979, // Servers.com
    21859, // Zenlayer
    62240, // Clouvider
    35916, // MultaCom
    46562, // Performive
];

/// mode: "off", "strict", or anything else: "cloud", the default. asn 0: not known
pub fn is_bot(mode: &str, asn: u32) -> bool {
    mode != "off" && (CLOUD.contains(&asn) || mode == "strict" && HOSTING.contains(&asn))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn relays_of_real_people_are_in_no_list() {
        // iCloud Private Relay, WARP, Google
        for asn in [13335, 36183, 20940, 16625, 54113, 714, 6185, 15169, 0] {
            assert!(!is_bot("strict", asn), "{asn}");
        }
    }
}
