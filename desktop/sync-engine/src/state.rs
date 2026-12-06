//! Persistent per-pair sync state (the *base*), stored as JSON outside the synced folders.
use crate::types::{Item, Meta};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct BaseEntry {
    pub a: Item,
    pub b: Item,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct PairState {
    /// path → what each side looked like after the last successful sync of that path
    #[serde(default)]
    pub entries: BTreeMap<String, BaseEntry>,
    #[serde(default)]
    pub cursor_a: Option<String>,
    #[serde(default)]
    pub cursor_b: Option<String>,
    #[serde(default)]
    pub meta: Option<Meta>,
    #[serde(default)]
    pub last_sync: Option<i64>,
}

impl PairState {
    pub fn file_count(&self) -> usize {
        self.entries.values().filter(|e| !e.a.kind.is_folder()).count()
    }
    /// Move a base entry (and, for folders, everything beneath it) to a new path.
    pub fn rekey(&mut self, from: &str, to: &str) {
        let prefix = format!("{from}/");
        let keys: Vec<String> = self.entries.keys().filter(|k| *k == from || k.starts_with(&prefix)).cloned().collect();
        for k in keys {
            let e = self.entries.remove(&k).unwrap();
            let nk = format!("{to}{}", &k[from.len()..]);
            self.entries.insert(nk, e);
        }
    }
}

pub fn load_json<T: DeserializeOwned>(path: &Path) -> Option<T> {
    let bytes = std::fs::read(path).ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// Atomic write (temp file + rename), 0600.
pub fn save_json<T: Serialize>(path: &Path, value: &T) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension(format!("tmp{}", std::process::id()));
    std::fs::write(&tmp, serde_json::to_vec_pretty(value).map_err(std::io::Error::other)?)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&tmp, path)
}
