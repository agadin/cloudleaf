//! A project folder on disk as a replica. Paths are NFC-normalised `a/b/c.tex` relative to the folder.
//! Safety: every path is validated and joined under the folder; nothing outside it is ever touched.
//! Deletions go to the macOS Trash (falling back to unlink when the volume has no Trash).
use crate::engine::Replica;
use crate::ignore;
use crate::types::*;
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use unicode_normalization::UnicodeNormalization;

/// Marks `path` as downloaded (`com.apple.quarantine`), so Gatekeeper assesses it when it is opened —
/// e.g. a `.command`/`.terminal`/`.app` that arrived from the cloud, a collaborator or the editor's
/// download button. Plain documents (.tex, .pdf, …) open without a prompt. Best effort, never follows
/// a symlink; a no-op off macOS.
pub fn quarantine(path: &Path) {
    #[cfg(target_os = "macos")]
    {
        use std::ffi::{c_char, c_int, c_void, CString};
        use std::os::unix::ffi::OsStrExt;
        extern "C" {
            fn setxattr(path: *const c_char, name: *const c_char, value: *const c_void, size: usize, position: u32, options: c_int) -> c_int;
        }
        const XATTR_NOFOLLOW: c_int = 0x0001;
        let Ok(p) = CString::new(path.as_os_str().as_bytes()) else { return };
        let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        // flags 0x0081 = downloaded by an app, not yet user-approved; agent name shows in the Gatekeeper dialog
        let value = format!("0081;{secs:08x};Cloudleaf;");
        // SAFETY: both strings are NUL-terminated and outlive the call; value/size describe a valid buffer.
        unsafe {
            setxattr(p.as_ptr(), c"com.apple.quarantine".as_ptr(), value.as_ptr() as *const c_void, value.len(), 0, XATTR_NOFOLLOW);
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = path;
}

pub struct DiskReplica {
    root: PathBuf,
    /// NFC path → actual on-disk path (names may be NFD on disk)
    real: HashMap<String, PathBuf>,
    /// Use the Trash for deletions (tests turn this off).
    pub use_trash: bool,
    /// Never modify the folder (one-shot "import a copy"): every write fails with ReadOnly.
    pub read_only: bool,
}

pub fn mtime_ns(meta: &fs::Metadata) -> Option<i128> {
    meta.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok().map(|d| d.as_nanos() as i128)
}

/// Validate a relative sync path: no empty/./.. components, no NUL, no absolute paths.
pub fn check_rel(path: &str) -> Result<()> {
    if path.is_empty() || path.starts_with('/') || path.contains('\0') || path.contains('\\') {
        return Err(SyncError::Skip(format!("unsafe path {path:?}")));
    }
    for seg in path.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Err(SyncError::Skip(format!("unsafe path {path:?}")));
        }
    }
    Ok(())
}

impl DiskReplica {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        DiskReplica { root: root.into(), real: HashMap::new(), use_trash: true, read_only: false }
    }
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// On-disk path for a sync path (existing NFD spelling if we saw one).
    fn abs(&self, path: &str) -> Result<PathBuf> {
        check_rel(path)?;
        if let Some(p) = self.real.get(path) {
            return Ok(p.clone());
        }
        // parent may exist under another normalisation
        let (dir, name) = match path.rfind('/') {
            Some(i) => (&path[..i], &path[i + 1..]),
            None => ("", path),
        };
        let base = if dir.is_empty() { self.root.clone() } else { self.abs(dir)? };
        let p = base.join(name);
        debug_assert!(p.components().all(|c| !matches!(c, Component::ParentDir)));
        if !p.starts_with(&self.root) {
            return Err(SyncError::Skip(format!("outside sync folder: {path}")));
        }
        Ok(p)
    }

    fn walk(&mut self, dir: &Path, rel: &str, base: &dyn Fn(&str) -> Option<Item>, out: &mut Snapshot) -> Result<()> {
        let rd = match fs::read_dir(dir) {
            Ok(r) => r,
            Err(e) => return Err(SyncError::Io(format!("{}: {e}", dir.display()))),
        };
        for ent in rd {
            let ent = ent?;
            let os = ent.file_name();
            let Some(raw) = os.to_str() else { continue }; // non-UTF-8 names can't sync
            let name: String = raw.nfc().collect();
            if ignore::is_junk_name(&name) {
                continue;
            }
            let path = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            let ft = ent.file_type()?;
            if ft.is_symlink() {
                continue; // never follow links out of the sync folder
            }
            let abs = ent.path();
            if ft.is_dir() {
                self.real.insert(path.clone(), abs.clone());
                out.items.insert(path.clone(), Item::folder(None));
                self.walk(&abs, &path, base, out)?;
            } else if ft.is_file() {
                let meta = ent.metadata()?;
                let size = meta.len();
                let mtime = mtime_ns(&meta);
                let cached = base(&path).filter(|b| b.size == Some(size) && b.mtime == mtime && mtime.is_some() && b.hash.is_some());
                let hash = match cached {
                    Some(b) => b.hash.unwrap(),
                    None => match fs::read(&abs) {
                        Ok(bytes) => git_blob_hash(&bytes),
                        Err(_) => continue, // vanished / placeholder not downloadable right now
                    },
                };
                self.real.insert(path.clone(), abs);
                out.items.insert(path, Item { kind: Kind::File, id: None, hash: Some(hash), size: Some(size), mtime });
            }
        }
        Ok(())
    }

    fn current(&self, path: &str) -> Result<Option<Item>> {
        let p = self.abs(path)?;
        match fs::symlink_metadata(&p) {
            Ok(m) if m.is_dir() => Ok(Some(Item::folder(None))),
            Ok(m) if m.is_file() => {
                let bytes = fs::read(&p)?;
                Ok(Some(Item { kind: Kind::File, id: None, hash: Some(git_blob_hash(&bytes)), size: Some(m.len()), mtime: mtime_ns(&m) }))
            }
            Ok(_) => Err(SyncError::Skip(format!("{path}: not a regular file"))),
            Err(_) => Ok(None),
        }
    }

    fn expect_matches(&self, path: &str, expect: Option<&Item>) -> Result<()> {
        let cur = self.current(path)?;
        match (expect, cur) {
            (None, None) => Ok(()),
            (Some(x), Some(c)) if x.hash == c.hash && x.kind.is_folder() == c.kind.is_folder() => Ok(()),
            _ => Err(SyncError::Conflict(format!("{path} changed on disk"))),
        }
    }

    fn remove_file(&self, p: &Path) -> Result<()> {
        if self.use_trash {
            let ctx = {
                #[allow(unused_mut)]
                let mut c = trash::TrashContext::default();
                #[cfg(target_os = "macos")]
                {
                    use trash::macos::{DeleteMethod, TrashContextExtMacos};
                    c.set_delete_method(DeleteMethod::NsFileManager);
                }
                c
            };
            if ctx.delete(p).is_ok() {
                return Ok(());
            }
        }
        fs::remove_file(p)?;
        Ok(())
    }
}

impl Replica for DiskReplica {
    fn label(&self) -> String {
        "folder".into()
    }

    fn snapshot(&mut self, base: &dyn Fn(&str) -> Option<Item>) -> Result<Snapshot> {
        self.real.clear();
        if !self.root.is_dir() {
            return Err(SyncError::Io(format!("folder missing: {}", self.root.display())));
        }
        let mut out = Snapshot { can_write: true, ..Default::default() };
        let root = self.root.clone();
        self.walk(&root, "", base, &mut out)?;
        Ok(out)
    }

    fn read(&mut self, path: &str, _item: &Item) -> Result<Content> {
        let bytes = fs::read(self.abs(path)?)?;
        let hash = git_blob_hash(&bytes);
        Ok(Content { bytes, hash, kind: Kind::File })
    }

    fn write(&mut self, path: &str, content: &Content, expect: Option<&Item>) -> Result<Item> {
        if self.read_only {
            return Err(SyncError::ReadOnly);
        }
        self.expect_matches(path, expect)?;
        let target = self.abs(path)?;
        let dir = target.parent().ok_or_else(|| SyncError::Skip(path.into()))?.to_path_buf();
        fs::create_dir_all(&dir)?;
        // atomic replace: temp file in the same folder (ignored by sync + watchers) then rename
        let tmp = dir.join(format!("{}{}-{}", ignore::TEMP_PREFIX, std::process::id(), now_ms()));
        {
            let mut f = fs::File::create(&tmp)?;
            f.write_all(&content.bytes)?;
            f.sync_all()?;
        }
        // content from the server (cloud, collaborators): Gatekeeper must check it before it runs
        quarantine(&tmp);
        if let Err(e) = fs::rename(&tmp, &target) {
            let _ = fs::remove_file(&tmp);
            return Err(e.into());
        }
        self.real.insert(path.to_string(), target.clone());
        let m = fs::metadata(&target)?;
        Ok(Item { kind: Kind::File, id: None, hash: Some(git_blob_hash(&content.bytes)), size: Some(m.len()), mtime: mtime_ns(&m) })
    }

    fn delete(&mut self, path: &str, item: &Item) -> Result<()> {
        if self.read_only {
            return Err(SyncError::ReadOnly);
        }
        self.expect_matches(path, Some(item))?;
        let p = self.abs(path)?;
        self.remove_file(&p)?;
        self.real.remove(path);
        Ok(())
    }

    fn mkdir(&mut self, path: &str) -> Result<Item> {
        if self.read_only {
            return Err(SyncError::ReadOnly);
        }
        let p = self.abs(path)?;
        fs::create_dir_all(&p)?;
        self.real.insert(path.to_string(), p);
        Ok(Item::folder(None))
    }

    fn rmdir(&mut self, path: &str, _item: &Item) -> Result<bool> {
        if self.read_only {
            return Err(SyncError::ReadOnly);
        }
        let p = self.abs(path)?;
        let Ok(rd) = fs::read_dir(&p) else { return Ok(true) };
        let mut junk = vec![];
        for e in rd {
            let e = e?;
            let name = e.file_name().to_string_lossy().into_owned();
            if ignore::is_junk_name(&name) && e.file_type()?.is_file() {
                junk.push(e.path());
            } else {
                return Ok(false);
            }
        }
        for j in junk {
            let _ = fs::remove_file(j);
        }
        match fs::remove_dir(&p) {
            Ok(()) => {
                self.real.remove(path);
                Ok(true)
            }
            Err(_) => Ok(false),
        }
    }

    fn rename(&mut self, from: &str, to: &str, item: &Item) -> Result<Item> {
        if self.read_only {
            return Err(SyncError::ReadOnly);
        }
        let src = self.abs(from)?;
        let dst = self.abs(to)?;
        if fs::symlink_metadata(&dst).is_ok() {
            return Err(SyncError::Conflict(format!("{to} exists")));
        }
        if !item.kind.is_folder() {
            self.expect_matches(from, Some(item))?;
        }
        if let Some(d) = dst.parent() {
            fs::create_dir_all(d)?;
        }
        fs::rename(&src, &dst)?;
        // re-key known real paths beneath
        let prefix = format!("{from}/");
        let keys: Vec<String> = self.real.keys().filter(|k| *k == from || k.starts_with(&prefix)).cloned().collect();
        for k in keys {
            self.real.remove(&k);
        }
        self.real.insert(to.to_string(), dst.clone());
        if item.kind.is_folder() {
            return Ok(Item::folder(None));
        }
        let m = fs::metadata(&dst)?;
        Ok(Item { kind: Kind::File, id: None, hash: item.hash.clone(), size: Some(m.len()), mtime: mtime_ns(&m) })
    }

    fn has_ids(&self) -> bool {
        false
    }
    fn stores_docs(&self) -> bool {
        false
    }
}
