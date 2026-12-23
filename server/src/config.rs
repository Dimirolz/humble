//! config.json in the data directory. The server looks at it every second, so most changes need no restart.
use crate::js::{sha256_hex, J};
use crate::time::valid_tz;
use crate::files;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, PartialEq)]
pub struct Config {
    /// the first is the default
    pub sites: Vec<String>,
    pub tz: String,
    /// the dashboard and its totals need no key
    pub public: bool,
    /// read at start only
    pub listen: String,
    pub owner_sha256: String,
    /// proxies whose X-Forwarded-For counts
    pub trusted_proxies: Vec<String>,
    /// query parameters kept in the stored path
    pub url_params: Vec<String>,
    /// "cloud": hits from cloud networks are bots; "strict": hosting companies too; "off"
    pub bot_networks: String,
}

pub fn path(data: &Path) -> PathBuf {
    data.join("config.json")
}
pub fn valid_site(s: &str) -> bool {
    !s.is_empty() && s.len() <= 253 && s.split('.').all(|l| !l.is_empty() && l.len() <= 63 && l.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-'))
}

impl Config {
    pub fn new(site: &str, tz: &str) -> Config {
        Config { sites: vec![site.into()], tz: tz.into(), public: false, listen: "127.0.0.1:8787".into(), owner_sha256: String::new(), trusted_proxies: vec!["127.0.0.0/8".into(), "::1/128".into()], url_params: vec![], bot_networks: "cloud".into() }
    }
    pub fn load(data: &Path) -> Result<Config, String> {
        let p = path(data);
        let b = std::fs::read(&p).map_err(|e| if e.kind() == std::io::ErrorKind::NotFound { format!("{}: not there. Run `humble setup --site <hostname>` first.", p.display()) } else { format!("{}: {e}", p.display()) })?;
        Self::read(&b).map_err(|e| format!("{}: {e}", p.display()))
    }
    fn read(b: &[u8]) -> Result<Config, String> {
        let j = J::parse(b).map_err(|e| format!("not JSON ({e})"))?;
        if j.i("format") != 1 {
            return Err("\"format\" must be 1".into());
        }
        let names = ["format", "sites", "tz", "public", "listen", "owner_sha256", "trusted_proxies", "url_params", "bot_networks"];
        if let J::Obj(o) = &j {
            if let Some((k, _)) = o.iter().find(|x| !names.contains(&&x.0[..])) {
                return Err(format!("unknown field {k:?}; known: {}", names.join(", ")));
            }
        }
        let list = |k: &str| j.list(k).iter().map(|x| x.str().map(String::from).ok_or(format!("{k}: a list of strings"))).collect::<Result<Vec<_>, _>>();
        let c = Config { sites: list("sites")?, tz: j.s("tz").into(), public: j.b("public"), listen: j.s("listen").into(), owner_sha256: j.s("owner_sha256").into(), trusted_proxies: list("trusted_proxies")?, url_params: list("url_params")?, bot_networks: j.s("bot_networks").into() };
        if c.sites.is_empty() {
            return Err("sites: at least one hostname".into());
        }
        if let Some(s) = c.sites.iter().find(|s| !valid_site(s)) {
            return Err(format!("sites: {s:?} is not a hostname (lower case, no https://)"));
        }
        if !valid_tz(&c.tz) {
            return Err(format!("tz: {:?} is not a time zone (an IANA name like Europe/Berlin)", c.tz));
        }
        if c.listen.parse::<SocketAddr>().is_err() {
            return Err(format!("listen: {:?} is not an address like 127.0.0.1:8787", c.listen));
        }
        if let Some(p) = c.trusted_proxies.iter().find(|p| net(p).is_none()) {
            return Err(format!("trusted_proxies: {p:?} is not an address or a network like 10.0.0.0/8"));
        }
        if !["cloud", "strict", "off"].contains(&&c.bot_networks[..]) {
            return Err("bot_networks: cloud, strict or off".into());
        }
        Ok(c)
    }
    pub fn save(&self, data: &Path) -> std::io::Result<()> {
        let one = |k: &str, v: J| format!("  {}: {v}", J::from(k));
        let l = |v: &[String]| crate::js::strs(v);
        let s = [one("format", J::from(1)), one("sites", l(&self.sites)), one("tz", J::from(&self.tz)), one("public", J::from(self.public)), one("listen", J::from(&self.listen)), one("owner_sha256", J::from(&self.owner_sha256)),
            one("trusted_proxies", l(&self.trusted_proxies)), one("url_params", l(&self.url_params)), one("bot_networks", J::from(&self.bot_networks))];
        files::replace(&path(data), format!("{{\n{}\n}}\n", s.join(",\n")).as_bytes())
    }
    pub fn owner(&self, key: &str) -> bool {
        !key.is_empty() && sha256_hex(key.as_bytes()) == self.owner_sha256
    }
    pub fn trusted(&self, ip: IpAddr) -> bool {
        self.trusted_proxies.iter().filter_map(|p| net(p)).any(|(n, bits)| match (n, ip) {
            (IpAddr::V4(n), IpAddr::V4(i)) => bits == 0 || (u32::from(n) ^ u32::from(i)) >> (32 - bits) == 0,
            (IpAddr::V6(n), IpAddr::V6(i)) => bits == 0 || (u128::from(n) ^ u128::from(i)) >> (128 - bits) == 0,
            _ => false,
        })
    }
}
/// "10.0.0.0/8" or one address
fn net(s: &str) -> Option<(IpAddr, u32)> {
    let (a, b) = s.split_once('/').map_or((s, None), |(a, b)| (a, Some(b)));
    let ip: IpAddr = a.parse().ok()?;
    let max = if ip.is_ipv4() { 32 } else { 128 };
    let bits = b.map_or(Some(max), |b| b.parse().ok())?;
    (bits <= max).then_some((ip, bits))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn round_trip_and_proxies() {
        let d = crate::testdir("config");
        let mut c = Config::new("blog.example.com", "Europe/Berlin");
        c.trusted_proxies.push("10.1.0.0/16".into());
        c.save(&d).unwrap();
        assert_eq!(Config::load(&d).unwrap(), c);
        for (ip, t) in [("127.0.0.1", true), ("127.9.9.9", true), ("::1", true), ("10.1.255.3", true), ("10.2.0.1", false), ("::2", false)] {
            assert_eq!(c.trusted(ip.parse().unwrap()), t, "{ip}");
        }
        for s in ["", "Blog.example.com", "https://a", "a..b", ".a", "~install", "a/b", "../x"] {
            assert!(!valid_site(s), "{s}");
        }
        assert!(Config::read(b"{\"format\":1,\"sites\":[\"a.b\"],\"tz\":\"UTC\",\"typo\":1}").unwrap_err().contains("typo"));
    }
}
