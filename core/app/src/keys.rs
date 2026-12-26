//! Keys: the owner's (its hash is in the settings) and the tokens in the document keys.json (src/core/scopes.ts, tokens.ts,
//! agent.ts). Only SHA-256 hashes are stored. It is read on every check, so a revoked token stops at once.
use crate::core::{Res, E};
use crate::js::{cut16, is_space, sha256_hex, trim, J};
use crate::time::iso_ms;
use crate::env::Env;
use crate::obj;
use crate::store::{Io, Op, Reply, Ver};
use std::sync::Arc;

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
        J::Arr(a) => a.iter().map(|x| x.str().map(|s| trim(s).to_lowercase())).collect::<Option<_>>()?,
        J::Str(s) => s.split(|c: char| is_space(c) || c == ',' || c == '+').map(str::to_lowercase).collect(),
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

pub const LETTERS: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const KEYS: &str = "keys.json";

pub struct Keys<'a> {
    pub env: &'a Env<'a>,
    pub io: &'a Io,
}
impl Keys<'_> {
    async fn load(&self) -> Res<(Option<Ver>, Arc<Vec<J>>)> {
        let Reply::Doc(d) = self.io.one(Op::Doc { key: KEYS.into() }).await? else { return Err(E::Internal("keys".into())) };
        let Some((v, b)) = d else { return Ok((None, Arc::default())) };
        let k = format!("keys/{v}");
        if let Some(t) = self.env.cache.get(&k) {
            return Ok((Some(v), t));
        }
        let t = J::parse(&b).ok().filter(|j| j.i("format") == 1).map(|j| j.list("tokens").to_vec()).ok_or_else(|| E::Internal(format!("{KEYS}: not a keys file this program can read")))?;
        let t = Arc::new(t);
        self.env.cache.put(k, t.clone(), b.len() * 2);
        Ok((Some(v), t))
    }
    /// changes the tokens; done again when somebody else changed them in between. None: nothing to change
    async fn edit<T>(&self, f: impl Fn(&mut Vec<J>) -> Option<T>) -> Res<Option<T>> {
        for _ in 0..20 {
            let (expect, v) = self.load().await?;
            let mut v = (*v).clone();
            let Some(r) = f(&mut v) else { return Ok(None) };
            let data = (obj! {"format": 1, "tokens": v}.to_string() + "\n").into_bytes();
            if let Reply::Swapped(true) = self.io.one(Op::Swap { key: KEYS.into(), expect, data }).await? {
                return Ok(Some(r));
            }
        }
        Err(E::Internal("the keys keep changing".into()))
    }
    fn info(t: &J) -> J {
        let at = |k: &str| t.get(k).and_then(J::num).map(|n| iso_ms(n as i64));
        obj! {"id": t.s("id"), "name": t.s("name"), "scope": Self::scope(t), "created": at("created"), "revoked": at("revoked"), "last_used": at("last_used")}
    }
    /// anything unknown reads as plain "read"
    fn scope(t: &J) -> &'static str {
        SCOPES.iter().find(|s| **s == t.s("scope")).unwrap_or(&"read")
    }
    pub async fn list(&self) -> Res<Vec<J>> {
        Ok(self.load().await?.1.iter().map(Self::info).collect())
    }
    /// the new token's info with the token itself, which is not kept
    pub async fn create(&self, name: &str, scope: &str) -> Res<J> {
        let now_ms = self.env.now / 1000;
        let id = self.env.random_text(8, b"abcdefghijklmnopqrstuvwxyz0123456789");
        let token = format!("{}{id}_{}", if can(scope, "annotate") { "hb_an_" } else { "hb_ro_" }, self.env.random_text(32, LETTERS));
        let t = obj! {"id": id, "hash": sha256_hex(token.as_bytes()), "name": cut16(trim(name), 64), "scope": scope, "created": now_ms, "revoked": J::Null, "last_used": J::Null};
        let info = Self::info(&t).with("token", token);
        self.edit(|v| Some(v.push(t.clone()))).await?;
        Ok(info)
    }
    /// true if a live token was revoked now
    pub async fn revoke(&self, id: &str) -> Res<bool> {
        let now_ms = self.env.now / 1000;
        Ok(self.edit(|v| v.iter_mut().find(|t| t.s("id") == id && t.has("revoked").is_none()).map(|t| t.set("revoked", now_ms))).await?.is_some())
    }
    pub async fn check(&self, key: &str) -> Res<Option<Who>> {
        let now_ms = self.env.now / 1000;
        let b = key.as_bytes();
        let shape = (key.starts_with("hb_ro_") || key.starts_with("hb_an_")) && (35..=79).contains(&b.len()) && b[14] == b'_' && b.iter().all(|c| c.is_ascii_alphanumeric() || b"_-".contains(c));
        if !shape {
            return Ok(None);
        }
        let h = sha256_hex(b);
        let v = self.load().await?.1;
        let Some(t) = v.iter().find(|t| t.s("hash") == h && t.has("revoked").is_none()) else { return Ok(None) };
        if now_ms - t.i("last_used") > LAST_USED_EVERY_MS {
            // only a nicety for `token list`: a full disk must not lock the readers out
            let _ = self.edit(|v| v.iter_mut().find(|t| t.s("hash") == h).map(|t| t.set("last_used", now_ms))).await;
        }
        Ok(Some(Who { role: Self::scope(t).into(), name: t.s("name").into(), id: Some(t.s("id").into()) }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scopes() {
        for (s, w) in [("raw+annotate", Some("annotate,raw")), ("Read, raw", Some("raw")), ("read", Some("read")), ("", None), ("admin", None)] {
            assert_eq!(parse_scope(&J::from(s)), w, "{s}");
        }
    }
}
