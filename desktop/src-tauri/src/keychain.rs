//! The cloud login — a `Cookie` header value such as `CF_Authorization=…` (Cloudflare Access) or the
//! server's own session cookie (password login) — lives only in the macOS Keychain (generic password,
//! service "Cloudleaf cloud login", account = cloud host) and in memory. It is never logged or written
//! anywhere else.
use security_framework::passwords::{delete_generic_password, get_generic_password, set_generic_password};

const SERVICE: &str = "Cloudleaf cloud login";

pub fn get(account: &str) -> Option<String> {
    if account.is_empty() {
        return None;
    }
    get_generic_password(SERVICE, account).ok().and_then(|b| String::from_utf8(b).ok()).filter(|s| !s.is_empty())
}

pub fn set(account: &str, value: &str) -> Result<(), String> {
    set_generic_password(SERVICE, account, value.as_bytes()).map_err(|e| e.to_string())
}

pub fn delete(account: &str) {
    let _ = delete_generic_password(SERVICE, account);
}

fn b64url_decode(s: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let (mut buf, mut bits) = (0u32, 0u32);
    for c in s.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'-' | b'+' => 62,
            b'_' | b'/' => 63,
            b'=' => break,
            _ => return None,
        } as u32;
        buf = (buf << 6) | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
            buf &= (1 << bits) - 1;
        }
    }
    Some(out)
}

fn one_jwt_exp(jwt: &str) -> Option<i64> {
    let payload = jwt.split('.').nth(1)?;
    let v: serde_json::Value = serde_json::from_slice(&b64url_decode(payload)?).ok()?;
    v.get("exp")?.as_i64()
}

/// Earliest `exp` (seconds) of any JWT-valued cookie in a `Cookie` header (`a=b; CF_Authorization=<jwt>`)
/// — read without verifying (the server verifies). Opaque session cookies have no visible expiry: the
/// server's 401 then tells us.
pub fn jwt_exp(cookie: &str) -> Option<i64> {
    cookie.split(';').filter_map(|kv| kv.trim().split_once('=').map(|(_, v)| v).or(Some(kv.trim()))).filter_map(one_jwt_exp).min()
}

/// `Cookie` header from (name, value) pairs, keeping only `keep` names when the server reported them.
pub fn cookie_header(pairs: &[(String, String)], keep: Option<&[String]>) -> String {
    pairs
        .iter()
        .filter(|(n, _)| keep.is_none_or(|k| k.iter().any(|x| x == n)))
        .map(|(n, v)| format!("{n}={v}"))
        .collect::<Vec<_>>()
        .join("; ")
}

pub fn jwt_expired(cookie: &str) -> bool {
    match jwt_exp(cookie) {
        Some(exp) => exp * 1000 <= cloudleaf_sync::now_ms() + 30_000,
        None => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reads_exp() {
        // header.{"email":"a@b","exp":1700000000}.sig
        let payload = "eyJlbWFpbCI6ImFAYiIsImV4cCI6MTcwMDAwMDAwMH0";
        let c = format!("CF_Authorization=eyJhbGciOiJSUzI1NiJ9.{payload}.c2ln");
        assert_eq!(jwt_exp(&c), Some(1_700_000_000));
        assert!(jwt_expired(&c));
        assert!(!jwt_expired("CF_Authorization=garbage"));
        assert_eq!(jwt_exp(&format!("other=1; {c}")), Some(1_700_000_000));
        assert_eq!(jwt_exp("cloudleaf_session=opaque"), None);
    }

    #[test]
    fn builds_cookie_header() {
        let p = vec![("CF_Authorization".to_string(), "j".to_string()), ("cl_sess".to_string(), "s".to_string()), ("x".to_string(), "y".to_string())];
        assert_eq!(cookie_header(&p, None), "CF_Authorization=j; cl_sess=s; x=y");
        assert_eq!(cookie_header(&p, Some(&["cl_sess".to_string()])), "cl_sess=s");
    }
}
