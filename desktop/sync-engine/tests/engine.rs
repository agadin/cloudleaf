//! Engine scenarios: server ⇄ server (peer sync) and server ⇄ folder (mirror, real disk in a temp dir).
use cloudleaf_sync::disk::DiskReplica;
use cloudleaf_sync::engine::{sync_pair, Options, Replica, Report};
use cloudleaf_sync::memory::MemReplica;
use cloudleaf_sync::state::PairState;
use cloudleaf_sync::*;
use std::fs;
use std::path::Path;

fn opts() -> Options {
    Options { stamp: "2026-12-05 1430".into(), ..Default::default() }
}

/// Run passes until nothing asks for a re-run (max 5). Returns the merged reports' interesting bits.
fn sync(a: &mut dyn Replica, b: &mut dyn Replica, st: &mut PairState, o: &Options) -> Vec<Report> {
    let mut out = vec![];
    for _ in 0..5 {
        let r = sync_pair(a, b, st, o).expect("pass failed");
        let again = r.rerun;
        out.push(r);
        if !again {
            return out;
        }
    }
    panic!("did not converge: {:#?}", out.last().unwrap());
}
fn conflicts(rs: &[Report]) -> Vec<(String, String)> {
    rs.iter().flat_map(|r| r.conflicts.clone()).collect()
}

fn write(root: &Path, rel: &str, s: &[u8]) {
    let p = root.join(rel);
    fs::create_dir_all(p.parent().unwrap()).unwrap();
    fs::write(p, s).unwrap();
}
fn read(root: &Path, rel: &str) -> Option<String> {
    fs::read(root.join(rel)).ok().map(|b| String::from_utf8_lossy(&b).into_owned())
}
fn disk(root: &Path) -> DiskReplica {
    let mut d = DiskReplica::new(root);
    d.use_trash = false;
    d
}
/// Make sure mtimes differ between successive edits (hash cache keys on size+mtime).
fn tick() {
    std::thread::sleep(std::time::Duration::from_millis(15));
}

// ------------------------------------------------------------------ peer (server ⇄ server)

#[test]
fn peer_initial_sync_both_directions() {
    let mut cloud = MemReplica::server("cloud");
    let mut local = MemReplica::server("local");
    cloud.put("main.tex", b"cloud main\n");
    cloud.put("figs/a.png", &[0, 1, 2]);
    local.put("notes.txt", b"local only\n");
    let mut st = PairState::default();
    let rs = sync(&mut cloud, &mut local, &mut st, &opts());
    assert!(conflicts(&rs).is_empty());
    assert_eq!(local.text("main.tex").unwrap(), "cloud main\n");
    assert_eq!(local.get("figs/a.png").unwrap(), &[0, 1, 2]);
    assert_eq!(cloud.text("notes.txt").unwrap(), "local only\n");
    // converged: another pass is a no-op
    let r = sync_pair(&mut cloud, &mut local, &mut st, &opts()).unwrap();
    assert!(!r.changed() && !r.rerun, "{r:#?}");
}

#[test]
fn peer_offline_edits_queue_and_merge() {
    let mut cloud = MemReplica::server("cloud");
    let mut local = MemReplica::server("local");
    cloud.put("a.tex", b"A\n");
    cloud.put("b.tex", b"B\n");
    let mut st = PairState::default();
    sync(&mut cloud, &mut local, &mut st, &opts());
    // go offline, edit locally, someone edits another file in the cloud
    cloud.online = false;
    local.put("a.tex", b"A edited offline\n");
    local.put("new.tex", b"new offline\n");
    assert!(matches!(sync_pair(&mut cloud, &mut local, &mut st, &opts()), Err(SyncError::Offline(_))));
    cloud.online = true;
    cloud.put("b.tex", b"B edited in cloud\n");
    let rs = sync(&mut cloud, &mut local, &mut st, &opts());
    assert!(conflicts(&rs).is_empty());
    assert_eq!(cloud.text("a.tex").unwrap(), "A edited offline\n");
    assert_eq!(cloud.text("new.tex").unwrap(), "new offline\n");
    assert_eq!(local.text("b.tex").unwrap(), "B edited in cloud\n");
}

#[test]
fn peer_true_conflict_keeps_cloud_in_place_and_both_get_the_copy() {
    let mut cloud = MemReplica::server("cloud");
    let mut local = MemReplica::server("local");
    cloud.put("main.tex", b"base\n");
    let mut st = PairState::default();
    sync(&mut cloud, &mut local, &mut st, &opts());
    cloud.put("main.tex", b"cloud version\n");
    local.put("main.tex", b"local version\n");
    let rs = sync(&mut cloud, &mut local, &mut st, &opts());
    let cp = "main (conflict 2026-12-05 1430).tex";
    assert_eq!(conflicts(&rs), vec![("main.tex".to_string(), cp.to_string())]);
    assert_eq!(cloud.text("main.tex").unwrap(), "cloud version\n");
    assert_eq!(local.text("main.tex").unwrap(), "cloud version\n");
    assert_eq!(local.text(cp).unwrap(), "local version\n");
    assert_eq!(cloud.text(cp).unwrap(), "local version\n");
}

#[test]
fn peer_renames_keep_ids() {
    let mut cloud = MemReplica::server("cloud");
    let mut local = MemReplica::server("local");
    cloud.put("ch/intro.tex", b"intro\n");
    cloud.put("ch/two.tex", b"two\n");
    let mut st = PairState::default();
    sync(&mut cloud, &mut local, &mut st, &opts());
    let local_id = local.entries["ch/intro.tex"].id.clone();
    cloud.mv("ch", "chapters"); // folder rename in the cloud
    let rs = sync(&mut cloud, &mut local, &mut st, &opts());
    assert!(rs.iter().any(|r| r.renamed_on_b == vec![("ch".to_string(), "chapters".to_string())]), "{rs:#?}");
    assert_eq!(local.entries["chapters/intro.tex"].id, local_id, "renamed, not re-created");
    assert!(local.get("ch/intro.tex").is_none());
    // and a local file rename goes the other way
    let cloud_id = cloud.entries["chapters/two.tex"].id.clone();
    local.mv("chapters/two.tex", "chapters/2.tex");
    sync(&mut cloud, &mut local, &mut st, &opts());
    assert_eq!(cloud.entries["chapters/2.tex"].id, cloud_id);
}

#[test]
fn peer_deletions_propagate_only_onto_unchanged_side() {
    let mut cloud = MemReplica::server("cloud");
    let mut local = MemReplica::server("local");
    cloud.put("keep.tex", b"k\n");
    cloud.put("gone.tex", b"g\n");
    cloud.put("edited.tex", b"e\n");
    let mut st = PairState::default();
    sync(&mut cloud, &mut local, &mut st, &opts());
    cloud.remove("gone.tex");
    cloud.remove("edited.tex");
    local.put("edited.tex", b"edited locally\n");
    sync(&mut cloud, &mut local, &mut st, &opts());
    assert!(local.get("gone.tex").is_none());
    assert_eq!(cloud.text("edited.tex").unwrap(), "edited locally\n", "local edit beats remote delete");
}

#[test]
fn peer_stale_write_reruns_into_conflict() {
    let mut cloud = MemReplica::server("cloud");
    let mut local = MemReplica::server("local");
    cloud.put("a.tex", b"base\n");
    let mut st = PairState::default();
    sync(&mut cloud, &mut local, &mut st, &opts());
    local.put("a.tex", b"local\n");
    // between the cloud snapshot and the write, someone edits in the cloud → 409 → re-plan → conflict copy
    cloud.race = Some(("a.tex".into(), b"cloud raced\n".to_vec()));
    let rs = sync(&mut cloud, &mut local, &mut st, &opts());
    assert!(rs[0].rerun);
    assert_eq!(cloud.text("a.tex").unwrap(), "cloud raced\n");
    let cs = conflicts(&rs);
    assert_eq!(cs.len(), 1);
    assert_eq!(cloud.text(&cs[0].1).unwrap(), "local\n");
}

#[test]
fn peer_metadata_merge() {
    let meta = |n: &str, c: &str, r: Option<&str>| Some(Meta { name: n.into(), compiler: c.into(), root_doc_path: r.map(String::from) });
    let mut cloud = MemReplica::server("cloud");
    let mut local = MemReplica::server("local");
    cloud.put("main.tex", b"x\n");
    // brand-new project pushed from local: cloud has no root doc yet → local's survives
    cloud.meta = meta("P", "pdflatex", None);
    local.meta = meta("P", "xelatex", Some("main.tex"));
    let mut st = PairState::default();
    sync(&mut cloud, &mut local, &mut st, &opts());
    assert_eq!(cloud.meta.clone().unwrap().root_doc_path.as_deref(), Some("main.tex"));
    assert_eq!(local.meta.clone().unwrap().compiler, "pdflatex", "first sync: cloud wins set fields");
    // rename locally only → goes to cloud; compiler changed in both → cloud wins
    local.meta = meta("P renamed", "lualatex", Some("main.tex"));
    cloud.meta = meta("P", "latex", Some("main.tex"));
    sync(&mut cloud, &mut local, &mut st, &opts());
    assert_eq!(cloud.meta.clone().unwrap().name, "P renamed");
    assert_eq!(local.meta.clone().unwrap().compiler, "latex");
}

#[test]
fn guard_holds_mass_deletions_until_approved() {
    let mut cloud = MemReplica::server("cloud");
    let mut local = MemReplica::server("local");
    for i in 0..30 {
        cloud.put(&format!("f{i}.tex"), format!("{i}\n").as_bytes());
    }
    let mut st = PairState::default();
    sync(&mut cloud, &mut local, &mut st, &opts());
    for i in 0..25 {
        local.remove(&format!("f{i}.tex"));
    }
    local.put("new.tex", b"new\n");
    let r = sync_pair(&mut cloud, &mut local, &mut st, &opts()).unwrap();
    let p = r.pending.clone().expect("guard should trip");
    assert_eq!(p.on_a.len(), 25);
    assert_eq!(cloud.files().len(), 31, "nothing deleted, but the new file still synced");
    let mut ok = opts();
    ok.allow_deletions = true;
    sync(&mut cloud, &mut local, &mut st, &ok);
    assert_eq!(cloud.files().len(), 6);
}

#[test]
fn read_only_cloud_never_receives_writes() {
    let mut cloud = MemReplica::server("cloud");
    let mut local = MemReplica::server("local");
    cloud.put("a.tex", b"a\n");
    let mut st = PairState::default();
    sync(&mut cloud, &mut local, &mut st, &opts());
    cloud.can_write = false;
    local.put("a.tex", b"local edit\n");
    let rs = sync(&mut cloud, &mut local, &mut st, &opts());
    assert_eq!(cloud.text("a.tex").unwrap(), "a\n");
    assert!(rs[0].skipped.iter().any(|s| s.contains("read-only")));
}

// ------------------------------------------------------------------ mirror (server ⇄ real folder)

#[test]
fn mirror_first_sync_merges_into_non_empty_folder() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(root, "main.tex", b"same\r\n"); // CRLF on disk, LF on the server: equivalent, no conflict
    write(root, "mine.txt", b"local file\n");
    write(root, "other.tex", b"local other\n");
    let mut server = MemReplica::server("local");
    server.put("main.tex", b"same\n");
    server.put("other.tex", b"server other\n");
    server.put("figs/p.png", &[9, 9]);
    let mut st = PairState::default();
    let rs = sync(&mut server, &mut disk(root), &mut st, &Options { ignore: true, ..opts() });
    assert_eq!(read(root, "main.tex").unwrap(), "same\r\n", "untouched");
    assert_eq!(server.text("mine.txt").unwrap(), "local file\n");
    assert_eq!(read(root, "other.tex").unwrap(), "server other\n");
    assert_eq!(read(root, "other (conflict 2026-12-05 1430).tex").unwrap(), "local other\n");
    assert_eq!(fs::read(root.join("figs/p.png")).unwrap(), vec![9, 9]);
    assert_eq!(conflicts(&rs).len(), 1);
}

#[test]
fn mirror_two_way_edits_atomic_save_and_ignores() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut server = MemReplica::server("local");
    server.put("main.tex", b"v1\n");
    let mut st = PairState::default();
    let o = Options { ignore: true, ..opts() };
    sync(&mut server, &mut disk(root), &mut st, &o);
    assert_eq!(read(root, "main.tex").unwrap(), "v1\n");

    // cloud → folder
    server.put("main.tex", b"v2 from editor\n");
    sync(&mut server, &mut disk(root), &mut st, &o);
    assert_eq!(read(root, "main.tex").unwrap(), "v2 from editor\n");

    // folder → cloud, via an editor's atomic save (temp + rename) plus build junk next to it
    tick();
    write(root, ".main.tex.swp", b"junk");
    write(root, "main.tex.tmp123", b"v3 typed in vs code\n");
    fs::rename(root.join("main.tex.tmp123"), root.join("main.tex")).unwrap();
    write(root, "main.aux", b"aux");
    write(root, "main.pdf", b"%PDF");
    write(root, "figs/plot.pdf", b"%PDF figure");
    write(root, ".DS_Store", b"x");
    write(root, "~$draft.docx", b"lock");
    sync(&mut server, &mut disk(root), &mut st, &o);
    assert_eq!(server.text("main.tex").unwrap(), "v3 typed in vs code\n");
    assert!(server.get("figs/plot.pdf").is_some(), "figure PDFs sync");
    for junk in ["main.aux", "main.pdf", ".DS_Store", ".main.tex.swp", "~$draft.docx"] {
        assert!(server.get(junk).is_none(), "{junk} must be ignored");
    }
}

#[test]
fn mirror_conflict_and_delete_rules() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut server = MemReplica::server("local");
    server.put("a.tex", b"a\n");
    server.put("b.tex", b"b\n");
    server.put("c.tex", b"c\n");
    let mut st = PairState::default();
    let o = Options { ignore: true, ..opts() };
    sync(&mut server, &mut disk(root), &mut st, &o);
    tick();
    // both edit a.tex → conflict copy on disk, cloud version in place, copy uploaded
    server.put("a.tex", b"a cloud\n");
    write(root, "a.tex", b"a disk\n");
    // disk deletes b.tex (cloud unchanged) → deleted in cloud
    fs::remove_file(root.join("b.tex")).unwrap();
    // cloud deletes c.tex while disk edited it → disk edit re-uploaded
    server.remove("c.tex");
    write(root, "c.tex", b"c edited\n");
    let rs = sync(&mut server, &mut disk(root), &mut st, &o);
    assert_eq!(read(root, "a.tex").unwrap(), "a cloud\n");
    let cp = "a (conflict 2026-12-05 1430).tex";
    assert_eq!(read(root, cp).unwrap(), "a disk\n");
    assert_eq!(server.text(cp).unwrap(), "a disk\n");
    assert!(server.get("b.tex").is_none());
    assert_eq!(server.text("c.tex").unwrap(), "c edited\n");
    assert_eq!(conflicts(&rs).len(), 1);
}

#[test]
fn mirror_renames_and_folders() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut server = MemReplica::server("local");
    server.put("ch/one.tex", b"one\n");
    server.put("img/x.png", &[1, 2, 3]);
    server.mkdir("empty").unwrap();
    let mut st = PairState::default();
    let o = Options { ignore: true, ..opts() };
    sync(&mut server, &mut disk(root), &mut st, &o);
    assert!(root.join("empty").is_dir(), "empty folders mirror");
    let id = server.entries["img/x.png"].id.clone();
    // rename on disk → move in the cloud (same entity)
    fs::create_dir_all(root.join("images")).unwrap();
    fs::rename(root.join("img/x.png"), root.join("images/x.png")).unwrap();
    fs::remove_dir(root.join("img")).unwrap(); // like Finder: drag the folder's only file out, delete the folder
    sync(&mut server, &mut disk(root), &mut st, &o);
    assert_eq!(server.entries["images/x.png"].id, id);
    assert!(!server.entries.contains_key("img"), "emptied folder removed: {:?}", server.entries.keys().collect::<Vec<_>>());
    // folder renamed in the cloud → renamed on disk
    server.mv("ch", "chapters");
    sync(&mut server, &mut disk(root), &mut st, &o);
    assert_eq!(read(root, "chapters/one.tex").unwrap(), "one\n");
    assert!(!root.join("ch").exists());
    // new local folder with a file → created in the cloud; new empty folder too
    write(root, "new/sub/n.tex", b"n\n");
    fs::create_dir_all(root.join("blank")).unwrap();
    sync(&mut server, &mut disk(root), &mut st, &o);
    assert_eq!(server.text("new/sub/n.tex").unwrap(), "n\n");
    assert!(server.entries.contains_key("blank"));
    // folder deleted on disk → deleted in the cloud (files unchanged)
    fs::remove_dir_all(root.join("new")).unwrap();
    sync(&mut server, &mut disk(root), &mut st, &o);
    assert!(!server.entries.keys().any(|k| k.starts_with("new")), "{:?}", server.entries.keys().collect::<Vec<_>>());
}

#[test]
fn mirror_guard_on_mass_local_deletion() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut server = MemReplica::server("local");
    for i in 0..10 {
        server.put(&format!("s/f{i}.tex"), b"x\n");
    }
    let mut st = PairState::default();
    let o = Options { ignore: true, ..opts() };
    sync(&mut server, &mut disk(root), &mut st, &o);
    // e.g. a cloud-drive client evicted the files
    fs::remove_dir_all(root.join("s")).unwrap();
    let r = sync_pair(&mut server, &mut disk(root), &mut st, &o).unwrap();
    assert_eq!(r.pending.unwrap().on_a.len(), 10);
    assert_eq!(server.files().len(), 10, "nothing deleted in the cloud");
}

#[test]
fn mirror_never_writes_outside_root() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("proj");
    fs::create_dir_all(&root).unwrap();
    let mut server = MemReplica::server("local");
    server.put("ok.tex", b"ok\n");
    server.entries.insert("../escape.tex".into(), cloudleaf_sync::memory::MemEntry { kind: Kind::Doc, id: "e".into(), bytes: b"bad".to_vec() });
    let mut st = PairState::default();
    // (with ignore rules on, ".." is already junk; check the disk replica's own guard)
    let rs = sync(&mut server, &mut disk(&root), &mut st, &opts());
    assert!(!dir.path().join("escape.tex").exists());
    assert!(rs[0].skipped.iter().chain(rs[0].errors.iter()).any(|s| s.contains("escape")), "{:#?}", rs[0]);
    assert_eq!(read(&root, "ok.tex").unwrap(), "ok\n");
}

#[test]
fn mirror_unicode_names_nfd_on_disk() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let nfd = "Cafe\u{301}.tex"; // as some tools write it
    write(root, nfd, b"x\n");
    let mut server = MemReplica::server("local");
    let mut st = PairState::default();
    let o = Options { ignore: true, ..opts() };
    sync(&mut server, &mut disk(root), &mut st, &o);
    assert!(server.get("Caf\u{e9}.tex").is_some(), "{:?}", server.files());
    let r = sync_pair(&mut server, &mut disk(root), &mut st, &o).unwrap();
    assert!(!r.changed(), "{r:#?}");
}

#[test]
fn mirror_reports_case_collisions_instead_of_looping() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut server = MemReplica::server("local");
    server.put("Fig.png", &[1]);
    server.put("fig.png", &[2]);
    let mut st = PairState::default();
    let rs = sync(&mut server, &mut disk(root), &mut st, &Options { ignore: true, ..opts() });
    assert!(rs[0].skipped.iter().any(|s| s.contains("upper/lower case")), "{:#?}", rs[0]);
    assert_eq!(fs::read(root.join("Fig.png")).unwrap(), vec![1]);
    assert_eq!(server.get("fig.png").unwrap(), &[2], "the cloud copy is untouched");
}

// ------------------------------------------------------------------ quarantine

#[cfg(target_os = "macos")]
#[test]
fn folder_writes_are_quarantined() {
    let dir = tempfile::tempdir().unwrap();
    let mut d = disk(dir.path());
    d.write("run.command", &types::Content::from_bytes(b"#!/bin/sh\necho hi\n".to_vec(), types::Kind::File), None).unwrap();
    let out = std::process::Command::new("/usr/bin/xattr").args(["-p", "com.apple.quarantine"]).arg(dir.path().join("run.command")).output().unwrap();
    let v = String::from_utf8_lossy(&out.stdout);
    assert!(v.starts_with("0081;") && v.trim_end().ends_with(";Cloudleaf;"), "quarantine attr: {v:?}");
}

#[test]
fn local_server_auth_helpers() {
    use cloudleaf_sync::server;
    let t = server::new_session_token();
    assert_eq!(t.len(), 64);
    assert_ne!(t, server::new_session_token());
    assert_eq!(server::bootstrap_url("http://127.0.0.1:8797/", &t, "/project"), format!("http://127.0.0.1:8797/__cl_bootstrap/{t}/project"));
    assert_eq!(server::local_auth(&t)().unwrap(), format!("cl_local={t}"));
}
