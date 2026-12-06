//! Project-level sync controller used by the desktop app and the `cloudleaf-sync` CLI.
//!
//! * Cloud pair (A = cloud, B = local server): every project on either side exists on both, with the
//!   SAME project id (new projects are created on the other side via POST /api/cloudleaf/sync/projects).
//! * Mirror pair (A = local server, B = `<root>/<project name>/`): opt-in per project or "all".
//!
//! Polling is cheap: `GET /api/cloudleaf/sync/projects` (D1 only) returns a cursor per project; a
//! project pair runs only when a cursor moved, its folder changed (file watcher), or on "Sync now".
use crate::api::{ApiReplica, Client, CookieSource, RemoteProject};
use crate::disk::DiskReplica;
use crate::engine::{sync_pair, Options, Report};
use crate::ignore;
use crate::state::{load_json, save_json, PairState};
use crate::types::*;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// No built-in server: the first-run wizard asks for the URL of the user's own Cloudleaf deployment
/// (or "local only"). Empty = no cloud.
pub const DEFAULT_CLOUD_URL: &str = "";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct Config {
    pub cloud_url: String,
    pub cloud_sync: bool,
    /// Project ids never synced with the cloud.
    pub cloud_excluded: BTreeSet<String>,
    pub mirror_root: Option<PathBuf>,
    pub mirror_all: bool,
    /// Explicit per-project mirror choice (overrides mirror_all).
    pub mirror_projects: BTreeMap<String, bool>,
    /// Per-project folder anywhere on disk, synced in place instead of `<mirror_root>/<name>/`
    /// (e.g. a folder opened from Finder and kept as the project's working copy).
    #[serde(default)]
    pub linked_folders: BTreeMap<String, PathBuf>,
    pub paused: bool,
}
impl Default for Config {
    fn default() -> Self {
        Config {
            cloud_url: DEFAULT_CLOUD_URL.into(),
            cloud_sync: false,
            cloud_excluded: BTreeSet::new(),
            mirror_root: None,
            mirror_all: true,
            mirror_projects: BTreeMap::new(),
            linked_folders: BTreeMap::new(),
            paused: false,
        }
    }
}
impl Config {
    /// Cloud sync is on and a server URL is configured.
    pub fn cloud_enabled(&self) -> bool {
        self.cloud_sync && !self.cloud_url.trim().is_empty()
    }
    pub fn mirrors(&self, pid: &str) -> bool {
        self.linked_folders.contains_key(pid) || (self.mirror_root.is_some() && self.mirror_projects.get(pid).copied().unwrap_or(self.mirror_all))
    }
    /// Folders to watch: the mirror root and every linked folder.
    pub fn watch_roots(&self) -> Vec<PathBuf> {
        self.mirror_root.iter().cloned().chain(self.linked_folders.values().cloned()).collect()
    }
}

#[derive(Debug, Clone, Serialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PairStatus {
    /// off | synced | syncing | offline | signin | error | paused | waiting
    pub state: String,
    pub message: Option<String>,
    pub last_sync: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Pending {
    /// "cloud" | "mirror"
    pub pair: String,
    pub count: usize,
    /// where the deletions would happen: "cloud" | "local" | "folder"
    pub target: String,
    pub sample: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectStatus {
    pub id: String,
    pub name: String,
    pub in_cloud: bool,
    pub in_local: bool,
    pub cloud_sync: bool,
    pub mirror: bool,
    pub folder: Option<String>,
    pub pending: Vec<Pending>,
    pub error: Option<String>,
    pub last_sync: Option<i64>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ConflictNote {
    pub project: String,
    pub path: String,
    pub copy: String,
    pub at: i64,
}

#[derive(Debug, Clone, Serialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub cloud: PairStatus,
    pub mirror: PairStatus,
    pub projects: Vec<ProjectStatus>,
    pub conflicts: Vec<ConflictNote>,
    pub activity: Vec<String>,
    pub cloud_user: Option<String>,
}
impl Status {
    /// One word for the menu-bar icon: idle | syncing | error | conflicts | signin | offline | paused | attention
    pub fn summary(&self) -> &'static str {
        let states = [self.cloud.state.as_str(), self.mirror.state.as_str()];
        if states.contains(&"paused") {
            return "paused";
        }
        if states.contains(&"signin") {
            return "signin";
        }
        if states.contains(&"error") || self.projects.iter().any(|p| p.error.is_some()) {
            return "error";
        }
        if self.projects.iter().any(|p| !p.pending.is_empty()) {
            return "attention";
        }
        if states.contains(&"syncing") {
            return "syncing";
        }
        if !self.conflicts.is_empty() {
            return "conflicts";
        }
        if states.contains(&"offline") {
            return "offline";
        }
        "idle"
    }
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Links {
    /// project ids that exist on both cloud and local and are paired
    linked: BTreeSet<String>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct MirrorIndex {
    /// project id → folder name under the mirror root
    folders: BTreeMap<String, String>,
    /// project id → project name the folder name was derived from
    names: BTreeMap<String, String>,
}

pub enum Command {
    SyncNow,
    Config(Config),
    /// Approve the held deletions of one pair ("cloud" | "mirror") of a project for one pass.
    Approve { pair: String, project: String },
    /// Forget the mirror base of a project (re-download / re-merge its folder).
    ResetMirror(String),
    /// Something changed under the mirror root.
    FolderEvent(PathBuf),
    /// Cloud login changed (signed in again).
    CloudAuthChanged,
    /// Sync one project local → cloud now and report the outcome (cloud compiles).
    FlushCloud { project: String, reply: Sender<std::result::Result<(), String>> },
    Shutdown,
}

pub struct Orchestrator {
    pub config: Config,
    local: Arc<Client>,
    cloud: Option<Arc<Client>>,
    cloud_cookie: Option<CookieSource>,
    state_dir: PathBuf,
    links: Links,
    mirror: MirrorIndex,
    /// project id → approval expiry: held deletions may proceed on BOTH pairs (folder → local → cloud cascade)
    approvals: HashMap<String, Instant>,
    pub status: Status,
    names: HashMap<String, String>,
    cloud_auth_failed: bool,
    /// projects whose local copy just changed through the other pair (doc cursors lag ~10 s)
    pub kick_cloud: HashSet<String>,
    pub kick_mirror: HashSet<String>,
    /// Set whenever a pair pass changed something (harness: run rounds until a quiet one).
    pub changed_since_reset: bool,
}

fn sanitize_folder_name(name: &str) -> String {
    let s: String = name.chars().map(|c| if matches!(c, '/' | ':' | '\\' | '\0') || c.is_control() { '-' } else { c }).collect();
    let s = s.trim().trim_start_matches('.').trim().to_string();
    if s.is_empty() { "Untitled".into() } else { s }
}

fn read_marker(dir: &Path) -> Option<String> {
    std::fs::read_to_string(dir.join(ignore::MARKER)).ok().and_then(|s| {
        serde_json::from_str::<serde_json::Value>(&s).ok().and_then(|v| v.get("projectId").and_then(|x| x.as_str()).map(String::from))
    })
}

impl Orchestrator {
    /// `local_auth`: the local server's per-launch session token (`server::local_auth`); the local server
    /// refuses requests without it.
    pub fn new(config: Config, local_url: &str, local_auth: Option<CookieSource>, cloud_cookie: Option<CookieSource>, state_dir: PathBuf) -> Self {
        let links = load_json(&state_dir.join("links.json")).unwrap_or_default();
        let mirror = load_json(&state_dir.join("mirror-index.json")).unwrap_or_default();
        let mut o = Orchestrator {
            config: config.clone(),
            local: Arc::new(Client::new(local_url, local_auth)),
            cloud: None,
            cloud_cookie,
            state_dir,
            links,
            mirror,
            approvals: HashMap::new(),
            status: Status::default(),
            names: HashMap::new(),
            cloud_auth_failed: false,
            kick_cloud: HashSet::new(),
            kick_mirror: HashSet::new(),
            changed_since_reset: false,
        };
        o.apply_config(config);
        o
    }

    pub fn apply_config(&mut self, config: Config) {
        if self.cloud.is_none() || self.config.cloud_url != config.cloud_url {
            self.cloud = Some(Arc::new(Client::new(&config.cloud_url, self.cloud_cookie.clone())));
            self.cloud_auth_failed = false;
        }
        self.config = config;
    }

    pub fn cloud_auth_changed(&mut self) {
        let url = self.config.cloud_url.clone();
        self.cloud = Some(Arc::new(Client::new(&url, self.cloud_cookie.clone())));
        self.cloud_auth_failed = false;
    }

    fn log(&mut self, msg: impl Into<String>) {
        let line = format!("{} {}", chrono::Local::now().format("%H:%M:%S"), msg.into());
        self.status.activity.push(line);
        let n = self.status.activity.len();
        if n > 80 {
            self.status.activity.drain(0..n - 80);
        }
    }

    fn pair_path(&self, pair: &str, pid: &str) -> PathBuf {
        self.state_dir.join(pair).join(format!("{pid}.json"))
    }
    fn load_pair(&self, pair: &str, pid: &str) -> PairState {
        load_json(&self.pair_path(pair, pid)).unwrap_or_default()
    }
    fn save_pair(&self, pair: &str, pid: &str, st: &PairState) {
        if let Err(e) = save_json(&self.pair_path(pair, pid), st) {
            eprintln!("cloudleaf-sync: saving state failed: {e}");
        }
    }
    fn save_links(&self) {
        let _ = save_json(&self.state_dir.join("links.json"), &self.links);
    }
    fn save_mirror_index(&self) {
        let _ = save_json(&self.state_dir.join("mirror-index.json"), &self.mirror);
    }

    fn project_status(&mut self, id: &str) -> &mut ProjectStatus {
        if let Some(i) = self.status.projects.iter().position(|p| p.id == id) {
            return &mut self.status.projects[i];
        }
        self.status.projects.push(ProjectStatus { id: id.into(), ..Default::default() });
        self.status.projects.last_mut().unwrap()
    }

    fn record(&mut self, pair: &str, pid: &str, name: &str, r: &Report) {
        let (a, b) = if pair == "cloud" { ("cloud", "local") } else { ("local", "folder") };
        let mut parts = vec![];
        if !r.a_to_b.is_empty() {
            parts.push(format!("{} {a}→{b}", r.a_to_b.len()));
        }
        if !r.b_to_a.is_empty() {
            parts.push(format!("{} {b}→{a}", r.b_to_a.len()));
        }
        let dels = r.deleted_on_a.len() + r.deleted_on_b.len();
        if dels > 0 {
            parts.push(format!("{dels} deleted"));
        }
        let renames = r.renamed_on_a.len() + r.renamed_on_b.len();
        if renames > 0 {
            parts.push(format!("{renames} renamed"));
        }
        if r.meta_to_a || r.meta_to_b {
            parts.push("settings".into());
        }
        if !parts.is_empty() {
            self.log(format!("{name} [{pair}]: {}", parts.join(", ")));
        }
        for (p, c) in &r.conflicts {
            self.log(format!("{name} [{pair}]: conflict on {p} → kept yours as {c}"));
            self.status.conflicts.push(ConflictNote { project: name.into(), path: p.clone(), copy: c.clone(), at: now_ms() });
        }
        let n = self.status.conflicts.len();
        if n > 30 {
            self.status.conflicts.drain(0..n - 30);
        }
        for s in r.skipped.iter().chain(r.errors.iter()) {
            if !s.contains("will retry") {
                self.log(format!("{name} [{pair}]: {s}"));
            }
        }
        let pending = r.pending.as_ref().map(|p| {
            let (target, list) = if !p.on_a.is_empty() { (a, &p.on_a) } else { (b, &p.on_b) };
            Pending { pair: pair.into(), count: list.len(), target: target.into(), sample: list.iter().take(8).cloned().collect() }
        });
        let ps = self.project_status(pid);
        ps.pending.retain(|x| x.pair != pair);
        if let Some(p) = pending {
            ps.pending.push(p);
        }
        ps.last_sync = Some(now_ms());
    }

    fn run_pair(&mut self, pair: &str, pid: &str, name: &str, a: &mut dyn crate::engine::Replica, b: &mut dyn crate::engine::Replica, ignore: bool) -> Result<bool> {
        let mut st = self.load_pair(pair, pid);
        let allow = self.approvals.get(pid).is_some_and(|t| t.elapsed() < Duration::from_secs(120));
        let opts = Options { ignore, allow_deletions: allow, ..Default::default() };
        let mut changed = false;
        for _ in 0..4 {
            let r = sync_pair(a, b, &mut st, &opts);
            self.save_pair(pair, pid, &st);
            let r = r?;
            changed |= r.changed();
            self.changed_since_reset |= r.changed() || r.rerun;
            self.record(pair, pid, name, &r);
            if !r.rerun {
                break;
            }
        }
        Ok(changed)
    }

    // ------------------------------------------------------------------ cloud ⇄ local

    /// One cloud round. `force` runs every linked project regardless of cursors.
    pub fn cloud_round(&mut self, force: bool) {
        if !self.config.cloud_enabled() {
            self.status.cloud = PairStatus { state: "off".into(), ..Default::default() };
            return;
        }
        if self.config.paused {
            self.status.cloud.state = "paused".into();
            return;
        }
        if self.cloud_auth_failed && !force {
            return;
        }
        let Some(cloud) = self.cloud.clone() else { return };
        let res = self.cloud_round_inner(&cloud, force);
        match res {
            Ok(()) => {
                let now = Some(now_ms());
                self.status.cloud = PairStatus { state: "synced".into(), message: None, last_sync: now };
            }
            Err(SyncError::Auth) => {
                self.cloud_auth_failed = true;
                self.status.cloud.state = "signin".into();
                self.status.cloud.message = Some("Sign in to Cloudleaf to sync with the cloud".into());
            }
            Err(SyncError::Offline(m)) => {
                let cloud_down = m.starts_with("local:");
                self.status.cloud.state = if cloud_down { "waiting".into() } else { "offline".into() };
                self.status.cloud.message = Some(if cloud_down { "Waiting for the local server".into() } else { "Offline — changes will sync when you're back online".into() });
            }
            Err(e) => {
                self.status.cloud.state = "error".into();
                self.status.cloud.message = Some(e.to_string());
            }
        }
    }

    fn cloud_round_inner(&mut self, cloud: &Arc<Client>, force: bool) -> Result<()> {
        let cloud_list = cloud.list_projects()?;
        if self.status.cloud_user.is_none() {
            if let Ok(s) = cloud.session() {
                self.status.cloud_user = Some(s.user.email);
            }
        }
        let local_list = self.local.list_projects().map_err(|e| match e {
            SyncError::Offline(m) => SyncError::Offline(format!("local: {m}")),
            e => e,
        })?;
        let c: HashMap<String, RemoteProject> = cloud_list.into_iter().map(|p| (p.id.clone(), p)).collect();
        let l: HashMap<String, RemoteProject> = local_list.into_iter().map(|p| (p.id.clone(), p)).collect();
        for p in c.values().chain(l.values()) {
            self.names.insert(p.id.clone(), p.name.clone());
        }
        let ids: BTreeSet<String> = c.keys().chain(l.keys()).cloned().collect();
        for id in ids {
            let excluded = self.config.cloud_excluded.contains(&id);
            let name = self.names.get(&id).cloned().unwrap_or_default();
            {
                let ps = self.project_status(&id);
                ps.name = name.clone();
                ps.in_cloud = c.contains_key(&id);
                ps.in_local = l.contains_key(&id);
                ps.cloud_sync = !excluded;
            }
            if excluded {
                continue;
            }
            let linked = self.links.linked.contains(&id);
            let res: Result<()> = (|| {
                match (c.get(&id), l.get(&id)) {
                    (Some(cp), Some(lp)) => {
                        if !linked {
                            self.links.linked.insert(id.clone());
                            self.save_links();
                        }
                        let st = self.load_pair("cloud", &id);
                        let moved = st.cursor_a.as_deref() != Some(cp.cursor.as_str()) || st.cursor_b.as_deref() != Some(lp.cursor.as_str());
                        if moved || force || self.kick_cloud.remove(&id) {
                            self.sync_cloud_project(cloud, &id, &name)?;
                        }
                    }
                    (Some(cp), None) => {
                        if cp.trashed && !linked {
                            return Ok(());
                        }
                        // new in the cloud, or deleted locally (deleting only locally is undone: delete on the website)
                        let compiler = cloud.manifest(&id).ok().and_then(|m| m.compiler);
                        self.local.create_project(&id, &cp.name, compiler.as_deref())?;
                        self.save_pair("cloud", &id, &PairState::default()); // fresh base: never "delete everything"
                        self.links.linked.insert(id.clone());
                        self.save_links();
                        self.changed_since_reset = true;
                        self.log(format!("{}: {} from the cloud", cp.name, if linked { "restored" } else { "new project" }));
                        self.sync_cloud_project(cloud, &id, &name)?;
                    }
                    (None, Some(lp)) => {
                        if linked {
                            // gone from the cloud (deleted there, or access removed): keep the local copy, stop pairing
                            self.links.linked.remove(&id);
                            self.save_links();
                            let _ = std::fs::remove_file(self.pair_path("cloud", &id));
                            self.log(format!("{}: no longer in the cloud — kept locally, unlinked", lp.name));
                            return Ok(());
                        }
                        let compiler = self.local.manifest(&id).ok().and_then(|m| m.compiler);
                        cloud.create_project(&id, &lp.name, compiler.as_deref())?;
                        self.save_pair("cloud", &id, &PairState::default());
                        self.links.linked.insert(id.clone());
                        self.save_links();
                        self.changed_since_reset = true;
                        self.log(format!("{}: uploaded new project to the cloud", lp.name));
                        self.sync_cloud_project(cloud, &id, &name)?;
                    }
                    (None, None) => {}
                }
                Ok(())
            })();
            match res {
                Ok(()) => self.project_status(&id).error = None,
                Err(e @ (SyncError::Auth | SyncError::Offline(_))) => return Err(e),
                Err(e) => {
                    self.log(format!("{name} [cloud]: {e}"));
                    self.project_status(&id).error = Some(e.to_string());
                }
            }
        }
        Ok(())
    }

    fn sync_cloud_project(&mut self, cloud: &Arc<Client>, id: &str, name: &str) -> Result<()> {
        self.status.cloud.state = "syncing".into();
        let mut a = ApiReplica::new(cloud.clone(), id, "cloud");
        let mut b = ApiReplica::new(self.local.clone(), id, "local");
        if self.run_pair("cloud", id, name, &mut a, &mut b, false)? {
            self.kick_mirror.insert(id.to_string());
        }
        Ok(())
    }

    // ------------------------------------------------------------------ local ⇄ folder

    /// One mirror round. `dirty` = project folder names with file events; `force` = all.
    pub fn mirror_round(&mut self, dirty: &HashSet<String>, force: bool) {
        let root = self.config.mirror_root.clone();
        if root.is_none() && self.config.linked_folders.is_empty() {
            self.status.mirror = PairStatus { state: "off".into(), message: Some("No folder sync target".into()), last_sync: None };
            return;
        }
        if self.config.paused {
            self.status.mirror.state = "paused".into();
            return;
        }
        let root_ok = root.as_ref().is_some_and(|r| r.is_dir());
        if root.is_some() && !root_ok && self.config.linked_folders.is_empty() {
            self.status.mirror = PairStatus {
                state: "error".into(),
                message: Some(format!("Sync folder unavailable: {}", root.as_ref().unwrap().display())),
                last_sync: self.status.mirror.last_sync,
            };
            return;
        }
        let list = match self.local.list_projects() {
            Ok(l) => l,
            Err(SyncError::Offline(_)) => {
                self.status.mirror.state = "waiting".into();
                self.status.mirror.message = Some("Waiting for the local server".into());
                return;
            }
            Err(e) => {
                self.status.mirror.state = "error".into();
                self.status.mirror.message = Some(e.to_string());
                return;
            }
        };
        let mut had_error = None;
        for p in &list {
            self.names.insert(p.id.clone(), p.name.clone());
            let enabled = self.config.mirrors(&p.id) && !p.trashed;
            {
                let ps = self.project_status(&p.id);
                ps.name = p.name.clone();
                ps.in_local = true;
                ps.mirror = enabled;
            }
            if !enabled {
                continue;
            }
            let resolved = match self.config.linked_folders.get(&p.id).cloned() {
                Some(dir) if dir.is_dir() => Ok(dir),
                Some(dir) => Err(SyncError::Other(format!("linked folder {} is missing", dir.display()))),
                None => match (&root, root_ok) {
                    (Some(r), true) => self.ensure_folder(r, p).map(|f| r.join(f)),
                    _ => Err(SyncError::Other("sync folder unavailable".into())),
                },
            };
            let dir = match resolved {
                Ok(d) => d,
                Err(e) => {
                    self.project_status(&p.id).error = Some(e.to_string());
                    had_error = Some(e.to_string());
                    continue;
                }
            };
            let folder = dir.display().to_string();
            self.project_status(&p.id).folder = Some(folder.clone());
            let st = self.load_pair("mirror", &p.id);
            let moved = st.cursor_a.as_deref() != Some(p.cursor.as_str());
            let kicked = self.kick_mirror.remove(&p.id);
            if !(moved || force || kicked || dirty.contains(&folder) || st.last_sync.is_none()) {
                continue;
            }
            self.status.mirror.state = "syncing".into();
            let mut a = ApiReplica::new(self.local.clone(), &p.id, "local");
            let mut b = DiskReplica::new(dir.clone());
            match self.run_pair("mirror", &p.id, &p.name, &mut a, &mut b, true) {
                Ok(changed) => {
                    if changed {
                        self.kick_cloud.insert(p.id.clone());
                    }
                    self.project_status(&p.id).error = None
                }
                Err(SyncError::Offline(_)) => {
                    self.status.mirror.state = "waiting".into();
                    return;
                }
                Err(e) => {
                    self.log(format!("{} [folder]: {e}", p.name));
                    self.project_status(&p.id).error = Some(e.to_string());
                    had_error = Some(e.to_string());
                }
            }
        }
        self.status.mirror = match had_error {
            None => PairStatus { state: "synced".into(), message: None, last_sync: Some(now_ms()) },
            Some(m) => PairStatus { state: "error".into(), message: Some(m), last_sync: self.status.mirror.last_sync },
        };
    }

    /// Folder for a project under the root: create on first use (merging into an existing folder of the
    /// same name), follow project renames, find a folder the user renamed (via its marker file).
    fn ensure_folder(&mut self, root: &Path, p: &RemoteProject) -> Result<String> {
        let desired = sanitize_folder_name(&p.name);
        let st = self.load_pair("mirror", &p.id);
        if let Some(cur) = self.mirror.folders.get(&p.id).cloned() {
            let cur_path = root.join(&cur);
            if cur_path.is_dir() {
                // project renamed in Cloudleaf → rename the folder (if the new name is free)
                let derived_from = self.mirror.names.get(&p.id).cloned().unwrap_or_default();
                if derived_from != p.name && cur != desired && !root.join(&desired).exists() {
                    std::fs::rename(&cur_path, root.join(&desired))?;
                    self.log(format!("{}: renamed folder {cur} → {desired}", p.name));
                    self.mirror.folders.insert(p.id.clone(), desired.clone());
                    self.mirror.names.insert(p.id.clone(), p.name.clone());
                    self.save_mirror_index();
                    return Ok(desired);
                }
                if derived_from != p.name {
                    self.mirror.names.insert(p.id.clone(), p.name.clone());
                    self.save_mirror_index();
                }
                return Ok(cur);
            }
            // missing: renamed by the user? look for our marker
            if let Ok(rd) = std::fs::read_dir(root) {
                for e in rd.flatten() {
                    if e.path().is_dir() && read_marker(&e.path()).as_deref() == Some(p.id.as_str()) {
                        let f = e.file_name().to_string_lossy().into_owned();
                        self.mirror.folders.insert(p.id.clone(), f.clone());
                        self.save_mirror_index();
                        self.log(format!("{}: folder found at {f}", p.name));
                        return Ok(f);
                    }
                }
            }
            if !st.entries.is_empty() {
                return Err(SyncError::Other(format!("folder \"{cur}\" is missing — restore it, or use \"Re-download\" in Settings")));
            }
        }
        // first time: pick a free name (a same-named folder without someone else's marker is merged into)
        let mut name = desired.clone();
        let candidate = root.join(&name);
        if candidate.exists() {
            match read_marker(&candidate) {
                Some(other) if other != p.id => name = format!("{desired} ({})", &p.id[p.id.len().saturating_sub(6)..]),
                _ => {}
            }
        }
        let dir = root.join(&name);
        std::fs::create_dir_all(&dir)?;
        let marker = serde_json::json!({ "projectId": p.id, "name": p.name, "note": "Cloudleaf folder sync marker — keep this file" });
        std::fs::write(dir.join(ignore::MARKER), serde_json::to_vec_pretty(&marker).unwrap())?;
        self.mirror.folders.insert(p.id.clone(), name.clone());
        self.mirror.names.insert(p.id.clone(), p.name.clone());
        self.save_mirror_index();
        Ok(name)
    }

    pub fn folder_for(&self, pid: &str) -> Option<PathBuf> {
        let root = self.config.mirror_root.as_ref()?;
        self.mirror.folders.get(pid).map(|f| root.join(f))
    }

    /// Approve a project's held deletions (both pairs, for the next 2 minutes, so they cascade).
    pub fn approve(&mut self, _pair: &str, pid: &str) {
        self.approvals.retain(|_, t| t.elapsed() < Duration::from_secs(120));
        self.approvals.insert(pid.into(), Instant::now());
    }

    pub fn reset_mirror(&mut self, pid: &str) {
        let _ = std::fs::remove_file(self.pair_path("mirror", pid));
        self.mirror.folders.remove(pid);
        self.save_mirror_index();
        self.project_status(pid).error = None;
    }

    /// Map a changed path under the mirror root to the project folder name it belongs to.
    /// Map a changed path to the absolute project folder it belongs to (linked folder or
    /// `<mirror_root>/<first component>`).
    pub fn folder_of_event(&self, path: &Path) -> Option<String> {
        for dir in self.config.linked_folders.values() {
            if path.starts_with(dir) {
                return Some(dir.display().to_string());
            }
        }
        let root = self.config.mirror_root.as_ref()?;
        let rel = path.strip_prefix(root).ok()?;
        let first = rel.components().next()?.as_os_str();
        Some(root.join(first).display().to_string())
    }

    /// Run the cloud pair of one project right now (cloud compiles need the latest local state there).
    pub fn flush_cloud(&mut self, pid: &str) -> std::result::Result<(), String> {
        if !self.config.cloud_enabled() || self.config.cloud_excluded.contains(pid) {
            return Err("this project is not synced with Cloudleaf Cloud".into());
        }
        self.kick_cloud.insert(pid.to_string());
        self.cloud_round(false);
        self.kick_cloud.clear();
        match (self.status.cloud.state.as_str(), self.status.projects.iter().find(|p| p.id == pid)) {
            ("offline", _) => Err("Cloudleaf Cloud is offline".into()),
            ("signin", _) => Err("sign in to Cloudleaf Cloud".into()),
            (_, Some(p)) if p.error.is_some() => Err(p.error.clone().unwrap()),
            (_, Some(p)) if p.in_cloud => Ok(()),
            _ => Err("the project is not in Cloudleaf Cloud yet".into()),
        }
    }
}

/// The sync thread: polls, debounces folder events, runs rounds, reports status after each step.
pub fn run(mut orch: Orchestrator, rx: Receiver<Command>, tx: Sender<Command>, on_status: impl Fn(&Status)) {
    let mut watcher: Option<notify::RecommendedWatcher> = None;
    let mut watched: Option<Vec<PathBuf>> = None;
    let mut dirty: HashSet<String> = HashSet::new();
    let mut last_event: Option<Instant> = None;
    let mut last_local = Instant::now() - Duration::from_secs(60);
    let mut last_cloud = Instant::now() - Duration::from_secs(60);
    let mut force = true;
    loop {
        // (re)watch the mirror root
        let roots = orch.config.watch_roots();
        if watched.as_ref() != Some(&roots) {
            watcher = None;
            watched = Some(roots.clone());
            if !roots.is_empty() {
                let tx2 = tx.clone();
                let w = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
                    if let Ok(ev) = res {
                        for p in ev.paths {
                            let _ = tx2.send(Command::FolderEvent(p));
                        }
                    }
                });
                if let Ok(mut w) = w {
                    use notify::Watcher;
                    for root in &roots {
                        let _ = w.watch(root, notify::RecursiveMode::Recursive);
                    }
                    watcher = Some(w);
                }
            }
        }
        let _keep = &watcher;
        match rx.recv_timeout(Duration::from_millis(500)) {
            Ok(Command::Shutdown) | Err(RecvTimeoutError::Disconnected) => return,
            Ok(Command::SyncNow) => force = true,
            Ok(Command::Config(c)) => {
                orch.apply_config(c);
                force = true;
            }
            Ok(Command::Approve { pair, project }) => {
                orch.approve(&pair, &project);
                force = true;
            }
            Ok(Command::ResetMirror(pid)) => {
                orch.reset_mirror(&pid);
                force = true;
            }
            Ok(Command::CloudAuthChanged) => {
                orch.cloud_auth_changed();
                force = true;
            }
            Ok(Command::FlushCloud { project, reply }) => {
                let _ = reply.send(orch.flush_cloud(&project));
                on_status(&orch.status);
                continue;
            }
            Ok(Command::FolderEvent(p)) => {
                let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                if !name.starts_with(ignore::TEMP_PREFIX) {
                    if let Some(f) = orch.folder_of_event(&p) {
                        dirty.insert(f);
                        last_event = Some(Instant::now());
                    }
                }
                continue; // keep draining events; the debounce below decides when to run
            }
            Err(RecvTimeoutError::Timeout) => {}
        }
        let quiet = last_event.is_none_or(|t| t.elapsed() > Duration::from_millis(1500));
        let mut ran = false;
        if force || !orch.kick_cloud.is_empty() || last_cloud.elapsed() > Duration::from_secs(4) {
            orch.cloud_round(force);
            orch.kick_cloud.clear(); // leftovers (offline/sign-in) are caught later by their cursors
            last_cloud = Instant::now();
            ran = true;
        }
        if force || !orch.kick_mirror.is_empty() || (quiet && !dirty.is_empty()) || last_local.elapsed() > Duration::from_secs(3) {
            let d = if quiet { std::mem::take(&mut dirty) } else { HashSet::new() };
            orch.mirror_round(&d, force);
            orch.kick_mirror.clear();
            last_local = Instant::now();
            if quiet {
                last_event = None;
            }
            ran = true;
        }
        force = false;
        if ran {
            on_status(&orch.status);
        }
    }
}
