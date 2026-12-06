//! One sync pass between two replicas of a project (A authoritative), driven by the pure decisions
//! in [`crate::merge`]. All writes are guarded: a replica refuses a write/delete if the item is no
//! longer what the snapshot said (409 on servers, re-hash on disk); the pass then asks for a re-run.
use crate::ignore;
use crate::merge::{self, Decision, FolderDecision, Guard};
use crate::state::{BaseEntry, PairState};
use crate::types::*;
use std::collections::{BTreeMap, BTreeSet, HashMap};

/// Max bytes a server accepts per file (worker MAX_UPLOAD_SIZE).
pub const MAX_UPLOAD: u64 = 50 * 1024 * 1024;

pub trait Replica {
    fn label(&self) -> String;
    /// Current state. `base` gives this replica's base item for a path (disk uses size+mtime to skip re-hashing).
    fn snapshot(&mut self, base: &dyn Fn(&str) -> Option<Item>) -> Result<Snapshot>;
    fn read(&mut self, path: &str, item: &Item) -> Result<Content>;
    /// Create/replace content at `path`. `expect` is what the snapshot saw there (None = nothing).
    fn write(&mut self, path: &str, content: &Content, expect: Option<&Item>) -> Result<Item>;
    /// Servers: create a binary file from a blob they already store, without transferring bytes.
    fn try_write_by_hash(&mut self, _path: &str, _hash: &str, _expect: Option<&Item>) -> Result<Option<Item>> {
        Ok(None)
    }
    /// Delete a doc/file if it is still `item`.
    fn delete(&mut self, path: &str, item: &Item) -> Result<()>;
    fn mkdir(&mut self, path: &str) -> Result<Item>;
    /// Remove a folder if empty (ignoring junk on disk). Ok(false) = not empty, kept.
    fn rmdir(&mut self, path: &str, item: &Item) -> Result<bool>;
    /// Move/rename (target parents are created). Returns the item at its new path.
    fn rename(&mut self, from: &str, to: &str, item: &Item) -> Result<Item>;
    /// True for servers: stable entity ids survive renames.
    fn has_ids(&self) -> bool;
    /// True for servers: docs are stored as normalised text.
    fn stores_docs(&self) -> bool;
    fn max_upload(&self) -> Option<u64> {
        None
    }
    fn set_meta(&mut self, _meta: &Meta, _changed: &MetaChange) -> Result<()> {
        Ok(())
    }
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct MetaChange {
    pub name: bool,
    pub compiler: bool,
    pub root_doc_path: bool,
}
impl MetaChange {
    pub fn any(&self) -> bool {
        self.name || self.compiler || self.root_doc_path
    }
}

#[derive(Debug, Clone)]
pub struct Options {
    /// Apply the folder-mirror ignore rules (junk, build outputs). Off for server ⇄ server.
    pub ignore: bool,
    pub guard: Guard,
    /// User approved the pending deletions for this pass.
    pub allow_deletions: bool,
    /// Conflict-name timestamp (`YYYY-MM-DD HHMM`).
    pub stamp: String,
}
impl Default for Options {
    fn default() -> Self {
        Options { ignore: false, guard: Guard::default(), allow_deletions: false, stamp: merge::conflict_stamp() }
    }
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct PendingDeletions {
    pub on_a: Vec<String>,
    pub on_b: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct Report {
    pub a_to_b: Vec<String>,
    pub b_to_a: Vec<String>,
    pub deleted_on_a: Vec<String>,
    pub deleted_on_b: Vec<String>,
    pub renamed_on_a: Vec<(String, String)>,
    pub renamed_on_b: Vec<(String, String)>,
    /// (original path, conflict-copy path)
    pub conflicts: Vec<(String, String)>,
    pub skipped: Vec<String>,
    pub errors: Vec<String>,
    pub pending: Option<PendingDeletions>,
    /// Something changed concurrently or a write created state the snapshot doesn't know: run again.
    pub rerun: bool,
    pub meta_to_a: bool,
    pub meta_to_b: bool,
}
impl Report {
    pub fn changed(&self) -> bool {
        !(self.a_to_b.is_empty() && self.b_to_a.is_empty() && self.deleted_on_a.is_empty() && self.deleted_on_b.is_empty()
            && self.renamed_on_a.is_empty() && self.renamed_on_b.is_empty() && self.conflicts.is_empty()
            && !self.meta_to_a && !self.meta_to_b)
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Side {
    A,
    B,
}

fn hash_of(it: Option<&Item>) -> Option<&str> {
    it.and_then(|i| i.hash.as_deref())
}

/// Errors that abort the whole pass (nothing sensible can continue).
fn fatal(e: &SyncError) -> bool {
    matches!(e, SyncError::Auth | SyncError::Offline(_))
}

pub fn sync_pair(a: &mut dyn Replica, b: &mut dyn Replica, state: &mut PairState, opts: &Options) -> Result<Report> {
    let mut report = Report::default();
    let base_a: HashMap<String, Item> = state.entries.iter().map(|(k, e)| (k.clone(), e.a.clone())).collect();
    let base_b: HashMap<String, Item> = state.entries.iter().map(|(k, e)| (k.clone(), e.b.clone())).collect();
    let mut snap_a = a.snapshot(&|p| base_a.get(p).cloned())?;
    let mut snap_b = b.snapshot(&|p| base_b.get(p).cloned())?;

    if opts.ignore {
        let all: BTreeSet<String> = snap_a.items.keys().chain(snap_b.items.keys()).cloned().collect();
        let exists = |p: &str| all.contains(p);
        snap_a.items.retain(|p, _| !ignore::is_ignored(p, &exists));
        snap_b.items.retain(|p, _| !ignore::is_ignored(p, &exists));
        state.entries.retain(|p, _| !ignore::is_ignored(p, &exists));
    }

    // ---- case collisions: a folder on macOS is case-insensitive, servers are not ----
    if opts.ignore {
        let mut seen: HashMap<String, String> = HashMap::new();
        let mut drop: Vec<String> = Vec::new();
        for p in snap_a.items.keys() {
            let lower = p.to_lowercase();
            match seen.get(&lower) {
                Some(first) => {
                    report.skipped.push(format!("{p}: differs from {first} only in upper/lower case; can't exist in a Mac folder"));
                    drop.push(p.clone());
                }
                None => {
                    seen.insert(lower, p.clone());
                }
            }
        }
        for p in drop {
            snap_a.items.remove(&p);
            state.entries.remove(&p);
        }
    }

    // ---- renames (keep ids/history instead of delete + re-create) ----
    detect_renames(Side::A, a, b, &mut snap_a, &mut snap_b, state, &mut report)?;
    detect_renames(Side::B, a, b, &mut snap_a, &mut snap_b, state, &mut report)?;

    // ---- plan files ----
    let paths: BTreeSet<String> = snap_a.items.keys().chain(snap_b.items.keys()).chain(state.entries.keys()).cloned().collect();
    let mut plan: Vec<(String, Decision)> = Vec::new();
    let mut folders: Vec<(String, FolderDecision)> = Vec::new();
    for p in &paths {
        let ia = snap_a.items.get(p);
        let ib = snap_b.items.get(p);
        let be = state.entries.get(p);
        let fa = ia.map(|i| i.kind.is_folder());
        let fb = ib.map(|i| i.kind.is_folder());
        let fbase = be.map(|e| e.a.kind.is_folder());
        let is_folder = fa.or(fb).or(fbase).unwrap_or(false);
        if fa.is_some() && fb.is_some() && fa != fb {
            report.skipped.push(format!("{p}: a folder on one side and a file on the other"));
            continue;
        }
        if fbase.is_some() && fbase != Some(is_folder) {
            state.entries.remove(p); // type changed since base (file ↔ folder): treat as new
        }
        let be = state.entries.get(p);
        if is_folder {
            folders.push((p.clone(), merge::decide_folder(be.is_some(), ia.is_some(), ib.is_some())));
            continue;
        }
        let base = be.and_then(|e| match (e.a.hash.as_deref(), e.b.hash.as_deref()) {
            (Some(x), Some(y)) => Some((x, y)),
            _ => None,
        });
        let (ha, hb) = (hash_of(ia), hash_of(ib));
        let mut d = merge::decide(base, ha, hb, ha.is_some() && ha == hb);
        if matches!(d, Decision::Conflict) {
            // hashes differ; maybe only newline style differs (disk CRLF vs server doc LF)
            if equivalent(a, b, p, ia.unwrap(), ib.unwrap()) {
                d = merge::decide(base, ha, hb, true);
            }
        }
        if d != Decision::Noop || be.is_some() {
            plan.push((p.clone(), d));
        }
    }

    // ---- deletion guard ----
    let del_a: Vec<String> = plan.iter().filter(|(_, d)| *d == Decision::DeleteOnA).map(|(p, _)| p.clone()).collect();
    let del_b: Vec<String> = plan.iter().filter(|(_, d)| *d == Decision::DeleteOnB).map(|(p, _)| p.clone()).collect();
    let synced = state.file_count();
    let hold_deletes = !opts.allow_deletions && (opts.guard.trips(del_a.len(), synced) || opts.guard.trips(del_b.len(), synced));
    if hold_deletes {
        report.pending = Some(PendingDeletions { on_a: del_a, on_b: del_b });
    }

    // ---- folders that must exist before files land in them ----
    for (p, d) in &folders {
        let r = match d {
            FolderDecision::CreateOnA if snap_a.can_write => a.mkdir(p).map(|it| {
                report.b_to_a.push(format!("{p}/"));
                (Some(it), snap_b.items.get(p).cloned())
            }),
            FolderDecision::CreateOnB => b.mkdir(p).map(|it| {
                report.a_to_b.push(format!("{p}/"));
                (snap_a.items.get(p).cloned(), Some(it))
            }),
            _ => continue,
        };
        match r {
            Ok((Some(ia), Some(ib))) => {
                state.entries.insert(p.clone(), BaseEntry { a: ia.clone(), b: ib.clone() });
                snap_a.items.insert(p.clone(), ia);
                snap_b.items.insert(p.clone(), ib);
            }
            Ok(_) => {}
            Err(e) if fatal(&e) => return Err(e),
            Err(e) => report.errors.push(format!("{p}/: {e}")),
        }
    }

    // ---- files ----
    let taken: BTreeSet<String> = paths.clone();
    let mut new_names: BTreeSet<String> = BTreeSet::new();
    for (p, d) in &plan {
        let ia = snap_a.items.get(p).cloned();
        let ib = snap_b.items.get(p).cloned();
        let res: Result<()> = (|| {
            match d {
                Decision::Noop => {
                    if let (Some(ia), Some(ib)) = (&ia, &ib) {
                        state.entries.insert(p.clone(), BaseEntry { a: ia.clone(), b: ib.clone() });
                    }
                }
                Decision::Adopt => {
                    state.entries.insert(p.clone(), BaseEntry { a: ia.clone().unwrap(), b: ib.clone().unwrap() });
                }
                Decision::Forget => {
                    state.entries.remove(p);
                }
                Decision::CopyAToB => {
                    let (sa, sb) = copy(a, b, p, ia.as_ref().unwrap(), ib.as_ref())?;
                    state.entries.insert(p.clone(), BaseEntry { a: sa, b: sb });
                    report.a_to_b.push(p.clone());
                }
                Decision::CopyBToA => {
                    if !snap_a.can_write {
                        report.skipped.push(format!("{p}: read-only project, local change not uploaded"));
                        return Ok(());
                    }
                    let (sb, sa) = copy(b, a, p, ib.as_ref().unwrap(), ia.as_ref())?;
                    state.entries.insert(p.clone(), BaseEntry { a: sa, b: sb });
                    report.b_to_a.push(p.clone());
                }
                Decision::DeleteOnB => {
                    if hold_deletes {
                        return Ok(());
                    }
                    b.delete(p, ib.as_ref().unwrap())?;
                    state.entries.remove(p);
                    report.deleted_on_b.push(p.clone());
                }
                Decision::DeleteOnA => {
                    if hold_deletes {
                        return Ok(());
                    }
                    if !snap_a.can_write {
                        report.skipped.push(format!("{p}: read-only project, local deletion not uploaded"));
                        return Ok(());
                    }
                    a.delete(p, ia.as_ref().unwrap())?;
                    state.entries.remove(p);
                    report.deleted_on_a.push(p.clone());
                }
                Decision::Conflict => {
                    let ib = ib.as_ref().unwrap();
                    let cp = merge::conflict_path(p, &opts.stamp, &|c| taken.contains(c) || new_names.contains(c));
                    new_names.insert(cp.clone());
                    // keep B's version as a conflict copy (synced to A on the next pass), then put A's in place
                    b.rename(p, &cp, ib)?;
                    report.conflicts.push((p.clone(), cp));
                    report.rerun = true;
                    let (sa, sb) = copy(a, b, p, ia.as_ref().unwrap(), None)?;
                    state.entries.insert(p.clone(), BaseEntry { a: sa, b: sb });
                }
            }
            Ok(())
        })();
        match res {
            Ok(()) => {}
            Err(SyncError::Conflict(msg)) => {
                report.rerun = true;
                report.errors.push(format!("{p}: {msg} (will retry)"));
            }
            Err(e) if fatal(&e) => return Err(e),
            Err(SyncError::Skip(msg)) => report.skipped.push(format!("{p}: {msg}")),
            Err(e) => report.errors.push(format!("{p}: {e}")),
        }
    }

    // ---- folder removals (deepest first) + base for folders on both sides ----
    let mut removals: Vec<&(String, FolderDecision)> =
        folders.iter().filter(|(_, d)| matches!(d, FolderDecision::RemoveOnAIfEmpty | FolderDecision::RemoveOnBIfEmpty)).collect();
    removals.sort_by_key(|(p, _)| std::cmp::Reverse(p.matches('/').count()));
    for (p, d) in removals {
        if hold_deletes {
            continue;
        }
        let res = match d {
            FolderDecision::RemoveOnAIfEmpty if snap_a.can_write => a.rmdir(p, snap_a.items.get(p).unwrap()).map(|ok| (ok, Side::A)),
            FolderDecision::RemoveOnBIfEmpty => b.rmdir(p, snap_b.items.get(p).unwrap()).map(|ok| (ok, Side::B)),
            _ => continue,
        };
        match res {
            Ok((true, side)) => {
                state.entries.remove(p);
                if side == Side::A { report.deleted_on_a.push(format!("{p}/")) } else { report.deleted_on_b.push(format!("{p}/")) }
            }
            // not empty: something inside still syncs → forget the base; the folder gets re-created on the other side
            Ok((false, _)) => {
                state.entries.remove(p);
                report.rerun = true;
            }
            Err(e) if fatal(&e) => return Err(e),
            Err(e) => report.errors.push(format!("{p}/: {e}")),
        }
    }
    for (p, d) in &folders {
        match d {
            FolderDecision::Adopt | FolderDecision::Noop => {
                if let (Some(ia), Some(ib)) = (snap_a.items.get(p), snap_b.items.get(p)) {
                    state.entries.insert(p.clone(), BaseEntry { a: ia.clone(), b: ib.clone() });
                }
            }
            FolderDecision::Forget => {
                state.entries.remove(p);
            }
            _ => {}
        }
    }

    // ---- project metadata (server ⇄ server) ----
    if let (Some(ma), Some(mb)) = (snap_a.meta.clone(), snap_b.meta.clone()) {
        sync_meta(a, b, &ma, &mb, state, snap_a.can_write, &mut report)?;
    }

    if report.changed() {
        report.rerun = true; // the next pass confirms and records fresh cursors
    }
    if !report.rerun && report.errors.is_empty() {
        state.cursor_a = snap_a.cursor.clone();
        state.cursor_b = snap_b.cursor.clone();
    } else {
        state.cursor_a = None;
        state.cursor_b = None;
    }
    state.last_sync = Some(now_ms());
    Ok(report)
}

/// Same document modulo newline style (only when a side stores docs as normalised text).
fn equivalent(a: &mut dyn Replica, b: &mut dyn Replica, p: &str, ia: &Item, ib: &Item) -> bool {
    let docs = (a.stores_docs() && ia.kind == Kind::Doc) || (b.stores_docs() && ib.kind == Kind::Doc);
    if !docs {
        return false;
    }
    let (Ok(ca), Ok(cb)) = (a.read(p, ia), b.read(p, ib)) else { return false };
    normalize_text(&ca.bytes) == normalize_text(&cb.bytes)
}

/// Copy `p` from src to dst. Returns (src base item, dst base item).
fn copy(src: &mut dyn Replica, dst: &mut dyn Replica, p: &str, item: &Item, expect: Option<&Item>) -> Result<(Item, Item)> {
    // by-hash only for binary files coming from a server (disk items are untyped: a text file there
    // may need to become a doc, which only an upload of its bytes decides)
    if item.kind == Kind::File && src.stores_docs() {
        if let Some(h) = &item.hash {
            if let Some(it) = dst.try_write_by_hash(p, h, expect)? {
                return Ok((item.clone(), it));
            }
        }
    }
    let content = src.read(p, item)?;
    if item.hash.as_deref() != Some(content.hash.as_str()) {
        return Err(SyncError::Conflict(format!("{} changed while syncing", src.label())));
    }
    if let Some(max) = dst.max_upload() {
        if content.bytes.len() as u64 > max {
            return Err(SyncError::Skip(format!("larger than {} MB", max / 1024 / 1024)));
        }
    }
    let written = dst.write(p, &content, expect)?;
    Ok((item.clone(), written))
}

fn detect_renames(
    side: Side, a: &mut dyn Replica, b: &mut dyn Replica, snap_a: &mut Snapshot, snap_b: &mut Snapshot, state: &mut PairState,
    report: &mut Report,
) -> Result<()> {
    let (x_has_ids, x_snap, y_snap) = match side {
        Side::A => (a.has_ids(), &*snap_a, &*snap_b),
        Side::B => (b.has_ids(), &*snap_b, &*snap_a),
    };
    let y_can_write = match side {
        Side::A => true,
        Side::B => snap_a.can_write,
    };
    if !y_can_write {
        return Ok(());
    }
    // candidates: (from, to)
    let mut moves: Vec<(String, String)> = Vec::new();
    if x_has_ids {
        let by_id: HashMap<&str, &str> =
            x_snap.items.iter().filter_map(|(p, it)| it.id.as_deref().map(|id| (id, p.as_str()))).collect();
        for (p, e) in &state.entries {
            let bx = if side == Side::A { &e.a } else { &e.b };
            let by = if side == Side::A { &e.b } else { &e.a };
            let Some(id) = bx.id.as_deref() else { continue };
            let Some(&q) = by_id.get(id) else { continue };
            if q == p || x_snap.items.get(p.as_str()).and_then(|i| i.id.as_deref()) == Some(id) {
                continue;
            }
            // the other side must still be exactly the base at the old path, and the new path free
            let Some(cur_y) = y_snap.items.get(p.as_str()) else { continue };
            if cur_y.kind != by.kind || (!by.kind.is_folder() && cur_y.hash != by.hash) {
                continue;
            }
            if y_snap.items.contains_key(q) || state.entries.contains_key(q) {
                continue;
            }
            moves.push((p.clone(), q.to_string()));
        }
    } else {
        // no ids (disk): a vanished file + a new file with the same content = a move
        let mut gone: HashMap<String, Vec<String>> = HashMap::new();
        for (p, e) in &state.entries {
            let bx = if side == Side::A { &e.a } else { &e.b };
            let by = if side == Side::A { &e.b } else { &e.a };
            if bx.kind.is_folder() || x_snap.items.contains_key(p) {
                continue;
            }
            match y_snap.items.get(p) {
                Some(cur_y) if cur_y.hash == by.hash => {}
                _ => continue,
            }
            if let Some(h) = &bx.hash {
                gone.entry(h.clone()).or_default().push(p.clone());
            }
        }
        let mut appeared: HashMap<String, Vec<String>> = HashMap::new();
        for (q, it) in &x_snap.items {
            if it.kind.is_folder() || state.entries.contains_key(q) || y_snap.items.contains_key(q) {
                continue;
            }
            if let Some(h) = &it.hash {
                if gone.contains_key(h) {
                    appeared.entry(h.clone()).or_default().push(q.clone());
                }
            }
        }
        for (h, froms) in gone {
            let Some(tos) = appeared.get(&h) else { continue };
            if froms.len() == 1 && tos.len() == 1 {
                moves.push((froms[0].clone(), tos[0].clone()));
            } else {
                // ambiguous: pair by identical file name only
                for f in &froms {
                    let fname = f.rsplit('/').next().unwrap();
                    let same: Vec<&String> = tos.iter().filter(|t| t.rsplit('/').next().unwrap() == fname).collect();
                    if same.len() == 1 && froms.iter().filter(|g| g.rsplit('/').next().unwrap() == fname).count() == 1 {
                        moves.push((f.clone(), same[0].clone()));
                    }
                }
            }
        }
    }
    // shallow first, so a folder move carries its children (their own moves then become no-ops)
    moves.sort_by_key(|(p, _)| p.matches('/').count());
    for (from, to) in moves {
        let Some(e) = state.entries.get(&from).cloned() else { continue };
        let (y, y_snap): (&mut dyn Replica, &mut Snapshot) = match side {
            Side::A => (&mut *b, &mut *snap_b),
            Side::B => (&mut *a, &mut *snap_a),
        };
        let Some(cur) = y_snap.items.get(&from).cloned() else { continue };
        if y_snap.items.contains_key(&to) {
            continue;
        }
        match y.rename(&from, &to, &cur) {
            Ok(_moved) => {
                state.rekey(&from, &to);
                rekey_snap(y_snap, &from, &to);
                // the moved item's id/hash on Y: refresh from a re-snapshot next pass; keep old sig meanwhile
                let _ = e;
                if side == Side::A {
                    report.renamed_on_b.push((from, to));
                } else {
                    report.renamed_on_a.push((from, to));
                }
            }
            Err(SyncError::Conflict(m)) => {
                report.rerun = true;
                report.errors.push(format!("rename {from} → {to}: {m} (will retry)"));
            }
            Err(e) if fatal(&e) => return Err(e),
            Err(e) => report.errors.push(format!("rename {from} → {to}: {e}")),
        }
    }
    Ok(())
}

fn rekey_snap(s: &mut Snapshot, from: &str, to: &str) {
    let prefix = format!("{from}/");
    let keys: Vec<String> = s.items.keys().filter(|k| *k == from || k.starts_with(&prefix)).cloned().collect();
    let mut moved: BTreeMap<String, Item> = BTreeMap::new();
    for k in keys {
        let it = s.items.remove(&k).unwrap();
        moved.insert(format!("{to}{}", &k[from.len()..]), it);
    }
    s.items.extend(moved);
    // parents of `to` that a server creates implicitly are unknown here → the caller re-runs
}

fn sync_meta(
    a: &mut dyn Replica, b: &mut dyn Replica, ma: &Meta, mb: &Meta, state: &mut PairState, a_writable: bool, report: &mut Report,
) -> Result<()> {
    let base = state.meta.clone();
    let mut to_a = MetaChange::default();
    let mut to_b = MetaChange::default();
    let mut result = ma.clone();
    // per field: A wins unless only B changed since base. On the first sync (no base) an unset value
    // on A (no root doc yet) takes B's, so pushing a new project doesn't wipe its settings.
    let b_only = |a_eq_base: Option<bool>, a_unset: bool| a_eq_base.unwrap_or(a_unset);
    if ma.name != mb.name {
        if b_only(base.as_ref().map(|bm| bm.name == ma.name), ma.name.is_empty()) {
            result.name = mb.name.clone();
            to_a.name = true;
        } else {
            to_b.name = true;
        }
    }
    if ma.compiler != mb.compiler {
        if b_only(base.as_ref().map(|bm| bm.compiler == ma.compiler), ma.compiler.is_empty()) {
            result.compiler = mb.compiler.clone();
            to_a.compiler = true;
        } else {
            to_b.compiler = true;
        }
    }
    if ma.root_doc_path != mb.root_doc_path {
        if b_only(base.as_ref().map(|bm| bm.root_doc_path == ma.root_doc_path), ma.root_doc_path.is_none()) {
            result.root_doc_path = mb.root_doc_path.clone();
            to_a.root_doc_path = true;
        } else {
            to_b.root_doc_path = true;
        }
    }
    if to_b.any() {
        match b.set_meta(&result, &to_b) {
            Ok(()) => report.meta_to_b = true,
            Err(e) if fatal(&e) => return Err(e),
            Err(e) => report.errors.push(format!("project settings: {e}")),
        }
    }
    if to_a.any() && a_writable {
        match a.set_meta(&result, &to_a) {
            Ok(()) => report.meta_to_a = true,
            Err(e) if fatal(&e) => return Err(e),
            Err(e) => report.errors.push(format!("project settings: {e}")),
        }
    }
    state.meta = Some(result);
    Ok(())
}
