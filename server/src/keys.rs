//! Keys: the owner's (its hash is in config.json) and the tokens in keys.json (src/core/scopes.ts, tokens.ts, agent.ts).
//! Only SHA-256 hashes are stored. The file is read on every check, so `humble token revoke` works at once.
use crate::core::{Res, E};
use crate::js::{cut16, sha256_hex, J};
use crate::time::iso_ms;
use crate::{files, obj};
use std::fs::{self, File};
use std::path::{Path, PathBuf};

pub const SCOPES: [&str; 4] = ["read", "annotate", "raw", "annotate,raw"];
const LAST_USED_EVERY_MS: i64 = 3_600_000;

/// a valid key's holder; role: "owner" or a scope
#[derive(Clone, Debug)]
pub struct Who {
    pub role: String,
    pub name: String,
    pub id: Option<String>,
}
pub fn can(role: &str, grant: &str) -> bool {
    role == "owner" || role.split(',').any(|g| g == grant)
}
/// a requested scope ("raw+annotate", ["read", "raw"], ...) in its stored form
pub fn parse_scope(v: &J) -> Option<&'static str> {
    let parts: Vec<String> = match v {
        J::Arr(a) => a.iter().map(|x| x.str().map(|s| s.trim().to_lowercase())).collect::<Option<_>>()?,
        J::Str(s) => s.split(|c: char| c.is_whitespace() || c == ',' || c == '+').map(str::to_lowercase).collect(),
        _ => return None,
    };
    let p: Vec<&String> = parts.iter().filter(|p| !p.is_empty()).collect();
    if p.is_empty() || p.iter().any(|x| !["read", "annotate", "raw"].contains(&&x[..])) {
        return None;
    }
    let has = |g: &str| p.iter().any(|x| *x == g);
    Some(match (has("annotate"), has("raw")) {
        (true, true) => SCOPES[3],
        (true, false) => SCOPES[1],
        (false, true) => SCOPES[2],
        _ => SCOPES[0],
    })
}

/// n random characters of an alphabet, without modulo bias
pub fn random_text(n: usize, alphabet: &[u8]) -> String {
    let top = 256 / alphabet.len() * alphabet.len();
    let mut s = String::new();
    while s.len() < n {
        s.extend(files::random(64).into_iter().filter(|b| (*b as usize) < top).map(|b| alphabet[b as usize % alphabet.len()] as char).take(n - s.len()));
    }
    s
}
pub const LETTERS: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

pub struct Keys(PathBuf);
impl Keys {
    pub fn new(data: &Path) -> Keys {
        Keys(data.join("keys.json"))
    }
    fn load(&self) -> Res<Vec<J>> {
        match fs::read(&self.0) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(vec![]),
            Err(e) => Err(E::Internal(format!("{}: {e}", self.0.display()))),
            Ok(b) => J::parse(&b).ok().filter(|j| j.i("format") == 1).map(|j| j.list("tokens").to_vec()).ok_or_else(|| E::Internal(format!("{}: not a keys file this program can read", self.0.display()))),
        }
    }
    /// changes the file under a lock: the server and a command may write at the same time
    fn edit<T>(&self, f: impl FnOnce(&mut Vec<J>) -> Option<T>) -> Res<Option<T>> {
        let lock = files::open_lock(&self.0.with_extension("lock"))?;
        lock.lock()?;
        let mut v = self.load()?;
        let r = f(&mut v);
        if r.is_some() {
            files::replace(&self.0, (obj! {"format": 1, "tokens": v}.to_string() + "\n").as_bytes())?;
        }
        drop::<File>(lock);
        Ok(r)
    }
    fn info(t: &J) -> J {
        let at = |k: &str| t.get(k).and_then(J::num).map(|n| iso_ms(n as i64));
        obj! {"id": t.s("id"), "name": t.s("name"), "scope": Self::scope(t), "created": at("created"), "revoked": at("revoked"), "last_used": at("last_used")}
    }
    /// anything unknown reads as plain "read"
    fn scope(t: &J) -> &'static str {
        SCOPES.iter().find(|s| **s == t.s("scope")).unwrap_or(&"read")
    }
    pub fn list(&self) -> Res<Vec<J>> {
        Ok(self.load()?.iter().map(Self::info).collect())
    }
    /// the new token's info with the token itself, which is not kept
    pub fn create(&self, name: &str, scope: &str, now_ms: i64) -> Res<J> {
        let id = random_text(8, b"abcdefghijklmnopqrstuvwxyz0123456789");
        let token = format!("{}{id}_{}", if can(scope, "annotate") { "hb_an_" } else { "hb_ro_" }, random_text(32, LETTERS));
        let t = obj! {"id": id, "hash": sha256_hex(token.as_bytes()), "name": cut16(name.trim(), 64), "scope": scope, "created": now_ms, "revoked": J::Null, "last_used": J::Null};
        let info = Self::info(&t).with("token", token);
        self.edit(|v| Some(v.push(t)))?;
        Ok(info)
    }
    /// true if a live token was revoked now
    pub fn revoke(&self, id: &str, now_ms: i64) -> Res<bool> {
        Ok(self.edit(|v| v.iter_mut().find(|t| t.s("id") == id && t.has("revoked").is_none()).map(|t| t.set("revoked", now_ms)))?.is_some())
    }
    pub fn check(&self, key: &str, now_ms: i64) -> Res<Option<Who>> {
        let b = key.as_bytes();
        let shape = (key.starts_with("hb_ro_") || key.starts_with("hb_an_")) && (35..=79).contains(&b.len()) && b[14] == b'_' && b.iter().all(|c| c.is_ascii_alphanumeric() || b"_-".contains(c));
        if !shape {
            return Ok(None);
        }
        let h = sha256_hex(b);
        let v = self.load()?;
        let Some(t) = v.iter().find(|t| t.s("hash") == h && t.has("revoked").is_none()) else { return Ok(None) };
        if now_ms - t.i("last_used") > LAST_USED_EVERY_MS {
            // only a nicety for `token list`: a full disk must not lock the readers out
            let _ = self.edit(|v| v.iter_mut().find(|t| t.s("hash") == h).map(|t| t.set("last_used", now_ms)));
        }
        Ok(Some(Who { role: Self::scope(t).into(), name: t.s("name").into(), id: Some(t.s("id").into()) }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scopes_and_tokens() {
        for (s, w) in [("raw+annotate", Some("annotate,raw")), ("Read, raw", Some("raw")), ("read", Some("read")), ("", None), ("admin", None)] {
            assert_eq!(parse_scope(&J::from(s)), w, "{s}");
        }
        let k = Keys::new(&crate::testdir("keys"));
        let t = k.create("claude", "annotate", 1000).unwrap();
        assert_eq!(k.check(t.s("token"), 2000).unwrap().unwrap().role, "annotate");
        assert!(k.check(&t.s("token").replace("hb_an_", "hb_ro_"), 2000).unwrap().is_none());
        assert!(k.revoke(t.s("id"), 3000).unwrap() && !k.revoke(t.s("id"), 3000).unwrap());
        assert!(k.check(t.s("token"), 4000).unwrap().is_none());
        assert!(!fs::read_to_string(&k.0).unwrap().contains(t.s("token")));
    }
}
