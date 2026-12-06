use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Hash)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Doc,
    File,
    Folder,
}

impl Kind {
    pub fn is_folder(self) -> bool {
        self == Kind::Folder
    }
}

/// One entry of a replica snapshot. `id` is the server entity id (None on disk); `hash` is the git
/// blob sha1 of the content (None for folders). Disk entries also carry size/mtime for hash caching.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Item {
    pub kind: Kind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mtime: Option<i128>,
}

impl Item {
    pub fn folder(id: Option<String>) -> Item {
        Item { kind: Kind::Folder, id, hash: None, size: None, mtime: None }
    }
    pub fn content(kind: Kind, id: Option<String>, hash: String) -> Item {
        Item { kind, id, hash: Some(hash), size: None, mtime: None }
    }
}

/// Project-level metadata synced between server replicas (cloud ⇄ local).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct Meta {
    pub name: String,
    pub compiler: String,
    pub root_doc_path: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct Snapshot {
    pub items: BTreeMap<String, Item>,
    pub can_write: bool,
    /// Server replicas: change cursor at snapshot time; disk: None.
    pub cursor: Option<String>,
    pub meta: Option<Meta>,
}

#[derive(Debug, Clone)]
pub struct Content {
    pub bytes: Vec<u8>,
    /// Hash of the content *as this replica stores it* (server docs: normalised text).
    pub hash: String,
    pub kind: Kind,
}
impl Content {
    pub fn from_bytes(bytes: Vec<u8>, kind: Kind) -> Content {
        Content { hash: git_blob_hash(&bytes), bytes, kind }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum SyncError {
    /// The replica's state is not what the plan expected (409 / file changed under us). Re-plan.
    Conflict(String),
    /// Login needed (Cloudflare Access cookie missing/expired).
    Auth,
    /// Server unreachable / offline.
    Offline(String),
    /// Item can't be synced (too large, invalid name, ...). Skip it, keep going.
    Skip(String),
    NotFound(String),
    ReadOnly,
    Io(String),
    Other(String),
}

impl std::fmt::Display for SyncError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SyncError::Conflict(s) => write!(f, "changed concurrently: {s}"),
            SyncError::Auth => write!(f, "sign-in needed"),
            SyncError::Offline(s) => write!(f, "offline: {s}"),
            SyncError::Skip(s) => write!(f, "skipped: {s}"),
            SyncError::NotFound(s) => write!(f, "not found: {s}"),
            SyncError::ReadOnly => write!(f, "read-only project"),
            SyncError::Io(s) => write!(f, "file error: {s}"),
            SyncError::Other(s) => write!(f, "{s}"),
        }
    }
}
impl std::error::Error for SyncError {}

impl From<std::io::Error> for SyncError {
    fn from(e: std::io::Error) -> Self {
        SyncError::Io(e.to_string())
    }
}

pub type Result<T> = std::result::Result<T, SyncError>;

/// git blob sha1: sha1("blob <len>\0" + bytes) — same as worker/src/lib/hash.ts.
pub fn git_blob_hash(bytes: &[u8]) -> String {
    let mut h = Sha1::new();
    h.update(format!("blob {}\0", bytes.len()).as_bytes());
    h.update(bytes);
    hex::encode(h.finalize())
}

/// Text as a Cloudleaf doc stores it: every newline style becomes `\n` (server: textToLines + join).
pub fn normalize_text(bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\r' {
            out.push(b'\n');
            if i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
                i += 1;
            }
        } else {
            out.push(bytes[i]);
        }
        i += 1;
    }
    out
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn blob_hash_matches_git() {
        // `printf 'hello\n' | git hash-object --stdin`
        assert_eq!(git_blob_hash(b"hello\n"), "ce013625030ba8dba906f756967f9e9ca394464a");
        assert_eq!(git_blob_hash(b""), "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
    }
    #[test]
    fn normalizes_newlines() {
        assert_eq!(normalize_text(b"a\r\nb\rc\n"), b"a\nb\nc\n");
        assert_eq!(normalize_text(b"\r\r\n"), b"\n\n");
    }
}
