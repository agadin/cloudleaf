//! In-memory replica for tests: behaves like a Cloudleaf server (ids, implicit mkdir -p, docs stored
//! as normalised text, 409-style guards) or, with `ids = false`, like a plain folder.
use crate::engine::{MetaChange, Replica};
use crate::types::*;
use std::collections::BTreeMap;

#[derive(Debug, Clone)]
pub struct MemEntry {
    pub kind: Kind,
    pub id: String,
    pub bytes: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct MemReplica {
    pub name: String,
    pub entries: BTreeMap<String, MemEntry>,
    pub ids: bool,
    pub docs: bool,
    pub can_write: bool,
    pub meta: Option<Meta>,
    pub next_id: u64,
    pub ops: Vec<String>,
    pub online: bool,
    /// Before the next write/delete, apply this edit (simulates a concurrent change → 409).
    pub race: Option<(String, Vec<u8>)>,
}

const TEXT_EXT: &[&str] = &[".tex", ".bib", ".txt", ".sty", ".cls", ".md", ".bst"];

impl MemReplica {
    pub fn server(name: &str) -> Self {
        MemReplica { name: name.into(), entries: BTreeMap::new(), ids: true, docs: true, can_write: true, meta: None, next_id: 1, ops: vec![], online: true, race: None }
    }
    pub fn folder(name: &str) -> Self {
        MemReplica { ids: false, docs: false, ..Self::server(name) }
    }
    fn new_id(&mut self) -> String {
        self.next_id += 1;
        format!("{}{:020x}", &self.name.chars().next().unwrap_or('x'), self.next_id)
    }
    fn kind_for(&self, path: &str, bytes: &[u8]) -> Kind {
        if self.docs && TEXT_EXT.iter().any(|e| path.ends_with(e)) && !bytes.contains(&0) {
            Kind::Doc
        } else {
            Kind::File
        }
    }
    fn mkdir_p(&mut self, dir: &str) {
        let mut cur = String::new();
        for part in dir.split('/').filter(|s| !s.is_empty()) {
            if !cur.is_empty() {
                cur.push('/');
            }
            cur.push_str(part);
            if !self.entries.contains_key(&cur) {
                let id = self.new_id();
                self.entries.insert(cur.clone(), MemEntry { kind: Kind::Folder, id, bytes: vec![] });
            }
        }
    }
    fn parent(path: &str) -> &str {
        path.rfind('/').map(|i| &path[..i]).unwrap_or("")
    }
    /// Test helper: put content (creating parents), like a user edit on this side.
    pub fn put(&mut self, path: &str, bytes: &[u8]) {
        self.mkdir_p(Self::parent(path));
        let kind = self.kind_for(path, bytes);
        let stored = if kind == Kind::Doc { normalize_text(bytes) } else { bytes.to_vec() };
        match self.entries.get_mut(path) {
            Some(e) => e.bytes = stored,
            None => {
                let id = self.new_id();
                self.entries.insert(path.into(), MemEntry { kind, id, bytes: stored });
            }
        }
    }
    pub fn get(&self, path: &str) -> Option<&[u8]> {
        self.entries.get(path).filter(|e| !e.kind.is_folder()).map(|e| e.bytes.as_slice())
    }
    pub fn text(&self, path: &str) -> Option<String> {
        self.get(path).map(|b| String::from_utf8_lossy(b).into_owned())
    }
    pub fn remove(&mut self, path: &str) {
        let prefix = format!("{path}/");
        self.entries.retain(|k, _| k != path && !k.starts_with(&prefix));
    }
    pub fn mv(&mut self, from: &str, to: &str) {
        let prefix = format!("{from}/");
        let keys: Vec<String> = self.entries.keys().filter(|k| *k == from || k.starts_with(&prefix)).cloned().collect();
        self.mkdir_p(Self::parent(to));
        for k in keys {
            let e = self.entries.remove(&k).unwrap();
            self.entries.insert(format!("{to}{}", &k[from.len()..]), e);
        }
    }
    pub fn files(&self) -> Vec<String> {
        self.entries.iter().filter(|(_, e)| !e.kind.is_folder()).map(|(k, _)| k.clone()).collect()
    }
    fn item(&self, e: &MemEntry) -> Item {
        if e.kind.is_folder() {
            Item::folder(self.ids.then(|| e.id.clone()))
        } else {
            Item { kind: e.kind, id: self.ids.then(|| e.id.clone()), hash: Some(git_blob_hash(&e.bytes)), size: Some(e.bytes.len() as u64), mtime: None }
        }
    }
    fn check_online(&self) -> Result<()> {
        if self.online { Ok(()) } else { Err(SyncError::Offline("test".into())) }
    }
    fn apply_race(&mut self) {
        if let Some((p, b)) = self.race.take() {
            self.put(&p, &b);
        }
    }
    fn expect_matches(&self, path: &str, expect: Option<&Item>) -> Result<()> {
        let cur = self.entries.get(path).map(|e| self.item(e));
        match (expect, cur) {
            (None, None) => Ok(()),
            (Some(x), Some(c)) if x.hash == c.hash && x.kind.is_folder() == c.kind.is_folder() => Ok(()),
            _ => Err(SyncError::Conflict(format!("{path} changed"))),
        }
    }
}

impl Replica for MemReplica {
    fn label(&self) -> String {
        self.name.clone()
    }
    fn snapshot(&mut self, _base: &dyn Fn(&str) -> Option<Item>) -> Result<Snapshot> {
        self.check_online()?;
        Ok(Snapshot {
            items: self.entries.iter().map(|(k, e)| (k.clone(), self.item(e))).collect(),
            can_write: self.can_write,
            cursor: Some(format!("{}", self.ops.len())),
            meta: self.meta.clone(),
        })
    }
    fn read(&mut self, path: &str, _item: &Item) -> Result<Content> {
        self.check_online()?;
        let e = self.entries.get(path).ok_or_else(|| SyncError::NotFound(path.into()))?;
        Ok(Content { bytes: e.bytes.clone(), hash: git_blob_hash(&e.bytes), kind: e.kind })
    }
    fn write(&mut self, path: &str, content: &Content, expect: Option<&Item>) -> Result<Item> {
        self.check_online()?;
        self.apply_race();
        self.expect_matches(path, expect)?;
        self.put(path, &content.bytes);
        self.ops.push(format!("write {path}"));
        Ok(self.item(&self.entries[path]))
    }
    fn delete(&mut self, path: &str, item: &Item) -> Result<()> {
        self.check_online()?;
        self.apply_race();
        self.expect_matches(path, Some(item))?;
        self.remove(path);
        self.ops.push(format!("delete {path}"));
        Ok(())
    }
    fn mkdir(&mut self, path: &str) -> Result<Item> {
        self.check_online()?;
        self.mkdir_p(path);
        self.ops.push(format!("mkdir {path}"));
        Ok(self.item(&self.entries[path]))
    }
    fn rmdir(&mut self, path: &str, _item: &Item) -> Result<bool> {
        self.check_online()?;
        let prefix = format!("{path}/");
        if self.entries.keys().any(|k| k.starts_with(&prefix)) {
            return Ok(false);
        }
        self.entries.remove(path);
        self.ops.push(format!("rmdir {path}"));
        Ok(true)
    }
    fn rename(&mut self, from: &str, to: &str, _item: &Item) -> Result<Item> {
        self.check_online()?;
        if self.entries.contains_key(to) {
            return Err(SyncError::Conflict(format!("{to} exists")));
        }
        if !self.entries.contains_key(from) {
            return Err(SyncError::Conflict(format!("{from} gone")));
        }
        self.mv(from, to);
        self.ops.push(format!("rename {from} -> {to}"));
        Ok(self.item(&self.entries[to]))
    }
    fn has_ids(&self) -> bool {
        self.ids
    }
    fn stores_docs(&self) -> bool {
        self.docs
    }
    fn set_meta(&mut self, meta: &Meta, _changed: &MetaChange) -> Result<()> {
        self.check_online()?;
        self.meta = Some(meta.clone());
        self.ops.push("meta".into());
        Ok(())
    }
}
