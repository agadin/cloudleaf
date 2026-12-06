//! Compile runner of the desktop app: the HTTP contract of the compile container (clsi behind nginx on
//! :8080, as used by worker/src/compiler/core.ts) served on 127.0.0.1 inside the app process, so the
//! local Worker's CompilerDO (desktop/local-server/entry.ts adapter) works unchanged.
//!
//! Engines (Settings → Compiler):
//! * **native** — app-managed TeX Live 2025 (same texmf trees as the compile image, see texlive.rs).
//!   No resident process: latexmk/TeX run per compile and exit. Same latexmk flags, timeout and
//!   output handling as clsi.
//! * **docker** — the compile image itself (`docker run`), started on demand, stopped when idle.
//! * **cloud** — the project is synced to the Cloudleaf cloud first, compiled there, and the output
//!   files are downloaded (zero local TeX memory).
//! * **auto** — native if installed, else Docker if running. Never the cloud (manual choice only).
//!
//! Every request must carry the per-launch token (`x-cloudleaf-compile-token`).
use crate::api::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum EngineChoice {
    #[default]
    Auto,
    Native,
    Docker,
    Cloud,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Engine {
    Native,
    Docker,
    Cloud,
}

/// How to run the native TeX Live (from texlive.rs).
#[derive(Debug, Clone)]
pub struct NativeTex {
    pub latexmk: PathBuf,
    /// Complete environment for TeX processes (PATH, LATEXMKRCSYS, TEXMF*, fonts).
    pub env: Vec<(String, String)>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerStatus {
    pub last_engine: Option<Engine>,
    pub last_status: Option<String>,
    pub last_ms: Option<u64>,
    pub compiling: usize,
    pub docker_container: bool,
    pub message: Option<String>,
}

type Provider<T> = Arc<dyn Fn() -> Option<T> + Send + Sync>;

#[derive(Clone)]
pub struct RunnerDeps {
    /// Compile dirs live in `<data_dir>/compiles/<projectId>/`.
    pub data_dir: PathBuf,
    /// Port of the local Cloudleaf server (blob URLs; rewritten to host.docker.internal for Docker).
    pub local_port: u16,
    pub token: String,
    pub engine: Arc<Mutex<EngineChoice>>,
    pub native: Provider<NativeTex>,
    /// (docker binary, image) when Docker is usable.
    pub docker: Provider<(PathBuf, String)>,
    /// Cloud client when a Cloudleaf Cloud target is configured and signed in.
    pub cloud: Provider<Arc<Client>>,
    /// Sync one project to the cloud now (blocking) before a cloud compile.
    pub flush_cloud: Arc<dyn Fn(&str) -> Result<(), String> + Send + Sync>,
    /// Docker container idle timeout.
    pub idle: Duration,
}

pub struct Runner {
    deps: RunnerDeps,
    port: u16,
    pub status: Mutex<RunnerStatus>,
    /// project → process group of the running latexmk
    running: Mutex<HashMap<String, i32>>,
    stopped: Mutex<HashSet<String>>,
    locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    /// project → engine that holds its synced state
    synced_on: Mutex<HashMap<String, Engine>>,
    docker_last_use: Mutex<Option<Instant>>,
}

pub const TOKEN_HEADER: &str = "x-cloudleaf-compile-token";
/// Constant-time byte comparison for the per-launch token (length is not secret).
fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}
const COMPILER_FLAGS: &[(&str, &str)] = &[("latex", "-pdfdvi"), ("lualatex", "-lualatex"), ("pdflatex", "-pdf"), ("xelatex", "-xelatex")];
/// Generated files that survive a full resync (like clsi: outputs and caches stay, stale inputs go).
const KEEP_EXT: &[&str] = &[
    "aux", "bbl", "blg", "toc", "lof", "lot", "out", "nav", "snm", "vrb", "fls", "fdb_latexmk", "log", "idx", "ind", "ilg", "glo", "gls",
    "glg", "ist", "bcf", "xdv", "dvi", "synctex", "gz", "nlo", "nls", "brf", "loa", "thm", "run.xml",
];

/// Paths in clsi requests: relative, no `..`, no empty segments (worker/src/compiler/clsi.ts isSafeRelPath).
pub fn safe_rel(p: &str) -> bool {
    !p.is_empty() && !p.starts_with('/') && !p.contains('\\') && !p.contains('\0') && p.split('/').all(|s| !s.is_empty() && s != "." && s != "..")
}
/// A path that is also safe as a bare command-line argument: [`safe_rel`] and no segment starting with
/// `-` (else e.g. `-out=/abs/path` is an option to texcount, not a file).
pub fn safe_arg_rel(p: &str) -> bool {
    safe_rel(p) && p.split('/').all(|s| !s.starts_with('-'))
}

/// Per-project compile settings that only the local user may change (never the project's files or a
/// compile request): `<data_dir>/compile-settings.json`. Default: everything off.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompileSettings {
    /// Projects whose TeX runs may use unrestricted `\write18` (`-shell-escape`). Opt-in per project:
    /// a project can run arbitrary commands with it.
    #[serde(default)]
    pub shell_escape: Vec<String>,
}

impl CompileSettings {
    pub fn path(data_dir: &Path) -> PathBuf {
        data_dir.join("compile-settings.json")
    }
    pub fn load(data_dir: &Path) -> CompileSettings {
        fs::read(Self::path(data_dir)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }
    pub fn save(&self, data_dir: &Path) -> Result<(), String> {
        fs::create_dir_all(data_dir).map_err(|e| e.to_string())?;
        write_atomic(&Self::path(data_dir), &serde_json::to_vec_pretty(self).unwrap())
    }
    pub fn shell_escape_allowed(&self, pid: &str) -> bool {
        self.shell_escape.iter().any(|p| p == pid)
    }
    pub fn set_shell_escape(&mut self, pid: &str, on: bool) {
        self.shell_escape.retain(|p| p != pid);
        if on {
            self.shell_escape.push(pid.to_string());
        }
    }
}

/// latexmk argv for a native compile of `main` (relative to `dir`). Hardened against project
/// content: `-norc` so no project `latexmkrc`/`.latexmkrc` (Perl, run by latexmk) or user rc is
/// read, then only the app's system rc via `-r` (`system_rc`, the LATEXMKRCSYS file); and
/// `-no-shell-escape` unless the user opted this project in (`shell_escape`).
pub fn latexmk_args(dir: &str, main: &str, engine_flag: &str, opts: &Value, system_rc: Option<&str>, shell_escape: bool) -> Vec<String> {
    let mut args: Vec<String> = vec!["-norc".into()];
    if let Some(rc) = system_rc {
        args.push("-r".into());
        args.push(rc.into());
    }
    args.extend(["-cd".into(), "-jobname=output".into(), format!("-auxdir={dir}"), format!("-outdir={dir}"), "-synctex=1".into(), "-interaction=batchmode".into(), "-time".into()]);
    args.push(if opts["stopOnFirstError"].as_bool() == Some(true) { "-halt-on-error".into() } else { "-f".into() });
    for f in opts["flags"].as_array().into_iter().flatten().filter_map(|v| v.as_str()) {
        if f == "-file-line-error" {
            args.push(f.into());
        }
    }
    args.push(if shell_escape { "-shell-escape".into() } else { "-no-shell-escape".into() });
    args.push(engine_flag.into());
    args.push(format!("{dir}/{main}"));
    args
}

fn safe_id(s: &str) -> bool {
    !s.is_empty() && s.len() <= 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}
fn safe_build(s: &str) -> bool {
    let mut it = s.split('-');
    matches!((it.next(), it.next(), it.next()), (Some(a), Some(b), None) if !a.is_empty() && !b.is_empty() && a.bytes().chain(b.bytes()).all(|c| c.is_ascii_hexdigit()))
}

pub fn new_build_id() -> String {
    format!("{:x}-{}", crate::now_ms(), crate::server::random_hex(8))
}

/// `synctex view` output → clsi `pdf` positions.
pub fn parse_synctex_view(out: &str) -> Vec<Value> {
    parse_synctex(out, |rec, label, value| match label {
        "Page" => int_prop(rec, "page", value),
        "h" => float_prop(rec, "h", value),
        "v" => float_prop(rec, "v", value),
        "W" => float_prop(rec, "width", value),
        "H" => float_prop(rec, "height", value),
        _ => {}
    })
}

/// `synctex edit` output → clsi `code` positions (paths relative to the compile dir).
pub fn parse_synctex_edit(out: &str, base: &Path) -> Vec<Value> {
    let base = base.to_string_lossy().to_string();
    parse_synctex(out, |rec, label, value| match label {
        "Input" => {
            let v = value.trim();
            let rel = v.strip_prefix(&format!("{base}/")).unwrap_or(v);
            let rel = rel.strip_prefix("./").unwrap_or(rel);
            rec.insert("file".into(), Value::String(rel.replace("/./", "/")));
        }
        "Line" => int_prop(rec, "line", value),
        "Column" => int_prop(rec, "column", value),
        _ => {}
    })
}

fn int_prop(rec: &mut serde_json::Map<String, Value>, k: &str, v: &str) {
    if let Ok(n) = v.trim().parse::<i64>() {
        rec.insert(k.into(), json!(n));
    }
}
fn float_prop(rec: &mut serde_json::Map<String, Value>, k: &str, v: &str) {
    if let Ok(n) = v.trim().parse::<f64>() {
        rec.insert(k.into(), json!(n));
    }
}
fn parse_synctex(out: &str, mut f: impl FnMut(&mut serde_json::Map<String, Value>, &str, &str)) -> Vec<Value> {
    let mut recs: Vec<serde_json::Map<String, Value>> = vec![];
    for line in out.lines() {
        let Some((label, value)) = line.split_once(':') else { continue };
        if label == "Output" {
            recs.push(serde_json::Map::new());
            continue;
        }
        if let Some(r) = recs.last_mut() {
            f(r, label, value);
        }
    }
    recs.into_iter().map(Value::Object).collect()
}

/// `texcount -nocol -inc` output → clsi wordcount object.
pub fn parse_texcount(out: &str) -> Value {
    let mut r = json!({"encode":"","textWords":0,"headWords":0,"outside":0,"headers":0,"elements":0,"mathInline":0,"mathDisplay":0,"errors":0,"messages":""});
    let num = |s: &str| s.trim().split(|c: char| !c.is_ascii_digit()).next().and_then(|n| n.parse::<i64>().ok()).unwrap_or(0);
    for line in out.lines() {
        let mut parts = line.splitn(3, ':');
        let data = parts.next().unwrap_or("");
        let info = parts.next().unwrap_or("");
        let set = |r: &mut Value, k: &str| r[k] = json!(num(info));
        if data.contains("Encoding") {
            r["encode"] = json!(info.trim());
        }
        if data.contains("in text") {
            set(&mut r, "textWords");
        }
        if data.contains("in head") {
            set(&mut r, "headWords");
        }
        if data.contains("outside") {
            set(&mut r, "outside");
        }
        if data.contains("of head") {
            set(&mut r, "headers");
        }
        if data.contains("Number of floats/tables/figures") {
            set(&mut r, "elements");
        }
        if data.contains("Number of math inlines") {
            set(&mut r, "mathInline");
        }
        if data.contains("Number of math displayed") {
            set(&mut r, "mathDisplay");
        }
        if data == "(errors" {
            set(&mut r, "errors");
        }
        if line.contains("!!! ") {
            let m = r["messages"].as_str().unwrap_or("").to_string() + line + "\n";
            r["messages"] = json!(m);
        }
    }
    r
}

/// `Range: bytes=a-b` → (offset, len); None = whole file; Err = unsatisfiable.
pub fn parse_range(h: Option<&str>, size: u64) -> Result<Option<(u64, u64)>, ()> {
    let Some(h) = h else { return Ok(None) };
    let Some(spec) = h.trim().strip_prefix("bytes=") else { return Ok(None) };
    if spec.contains(',') {
        return Ok(None);
    }
    let (a, b) = spec.split_once('-').ok_or(())?;
    let (start, end) = if a.is_empty() {
        let n: u64 = b.parse().map_err(|_| ())?;
        if n == 0 {
            return Err(());
        }
        (size.saturating_sub(n), size.saturating_sub(1))
    } else {
        let s: u64 = a.parse().map_err(|_| ())?;
        let e: u64 = if b.is_empty() { size.saturating_sub(1) } else { b.parse::<u64>().map_err(|_| ())?.min(size.saturating_sub(1)) };
        (s, e)
    };
    if size == 0 || start > end || start >= size {
        return Err(());
    }
    Ok(Some((start, end - start + 1)))
}

fn content_type(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or("") {
        "pdf" => "application/pdf",
        "log" | "blg" | "aux" | "txt" | "bbl" | "out" | "toc" => "text/plain; charset=utf-8",
        "gz" => "application/gzip",
        "zip" => "application/zip",
        "png" => "image/png",
        "svg" => "image/svg+xml",
        _ => "application/octet-stream",
    }
}

struct Reply {
    status: u16,
    ctype: String,
    body: Vec<u8>,
    headers: Vec<(String, String)>,
    /// Stream this file as the body instead (large PDFs are never held in memory).
    file: Option<fs::File>,
}
impl Reply {
    fn json(status: u16, v: Value) -> Self {
        Reply { status, ctype: "application/json".into(), body: serde_json::to_vec(&v).unwrap(), headers: vec![], file: None }
    }
    fn text(status: u16, s: &str) -> Self {
        Reply { status, ctype: "text/plain; charset=utf-8".into(), body: s.as_bytes().to_vec(), headers: vec![], file: None }
    }
    fn empty(status: u16) -> Self {
        Reply { status, ctype: "text/plain".into(), body: vec![], headers: vec![], file: None }
    }
}

impl Runner {
    fn dir(&self, pid: &str) -> PathBuf {
        self.deps.data_dir.join("compiles").join(pid)
    }
    fn compile_dir(&self, pid: &str) -> PathBuf {
        self.dir(pid).join("compile")
    }
    fn build_dir(&self, pid: &str, build: &str) -> PathBuf {
        self.dir(pid).join("output").join(build)
    }
    fn lock(&self, pid: &str) -> Arc<Mutex<()>> {
        self.locks.lock().unwrap().entry(pid.to_string()).or_default().clone()
    }

    /// Engines that could run right now (for Settings and Auto).
    pub fn available(&self) -> (bool, bool, bool) {
        ((self.deps.native)().is_some(), (self.deps.docker)().is_some(), (self.deps.cloud)().is_some())
    }

    /// Ordered candidates for this compile.
    fn candidates(&self) -> Result<Vec<Engine>, String> {
        let choice = *self.deps.engine.lock().unwrap();
        let (native, docker, cloud) = self.available();
        let list = match choice {
            EngineChoice::Native => vec![Engine::Native],
            EngineChoice::Docker => vec![Engine::Docker],
            EngineChoice::Cloud => vec![Engine::Cloud],
            // Auto never compiles in the cloud (local-first); cloud is an explicit choice only
            EngineChoice::Auto => [(native, Engine::Native), (docker, Engine::Docker)].into_iter().filter(|(ok, _)| *ok).map(|(_, e)| e).collect(),
        };
        let usable: Vec<Engine> = list
            .into_iter()
            .filter(|e| match e {
                Engine::Native => native,
                Engine::Docker => docker,
                Engine::Cloud => cloud,
            })
            .collect();
        if usable.is_empty() {
            return Err(match choice {
                EngineChoice::Native => "TeX Live is not installed yet: Settings → Compiler → Install TeX Live.".into(),
                EngineChoice::Docker => "Start Docker Desktop to compile with Docker (Settings → Compiler).".into(),
                EngineChoice::Cloud => "Cloud compiles need a Cloudleaf Cloud sync target and sign-in.".into(),
                EngineChoice::Auto => "No compiler available: install TeX Live 2025 (Settings → Compiler) or start Docker Desktop.".into(),
            });
        }
        Ok(usable)
    }

    fn handle(&self, method: &str, url: &str, headers: &[(String, String)], body: Vec<u8>) -> Reply {
        let (path, query) = url.split_once('?').unwrap_or((url, ""));
        let q: HashMap<String, String> = url::form_urlencoded::parse(query.as_bytes()).into_owned().collect();
        let parts: Vec<String> = path.split('/').filter(|s| !s.is_empty()).map(|s| url::form_urlencoded::parse(format!("x={s}").as_bytes()).next().map(|(_, v)| v.into_owned()).unwrap_or_default()).collect();
        let p: Vec<&str> = parts.iter().map(String::as_str).collect();
        let hdr = |n: &str| headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(n)).map(|(_, v)| v.as_str());
        match (method, p.as_slice()) {
            ("GET", ["health"]) => Reply::text(200, "OK"),
            ("GET", ["cloudleaf", "aux", _]) => Reply::empty(404), // compile dirs persist on disk: no aux snapshot needed
            ("PUT", ["cloudleaf", "aux", _]) => Reply::json(200, json!({"restored": 0})),
            ("POST", ["project", pid, "compile"]) if safe_id(pid) => self.compile(pid, &body),
            ("POST", ["project", pid, "compile", "stop"]) if safe_id(pid) => {
                self.stop(pid);
                Reply::empty(204)
            }
            ("DELETE", ["project", pid]) if safe_id(pid) => {
                self.stop(pid);
                let _g = self.lock(pid);
                let _ = fs::remove_dir_all(self.dir(pid));
                self.synced_on.lock().unwrap().remove(*pid);
                if self.docker_up() {
                    let _ = self.docker_fetch("DELETE", &format!("/project/{pid}"), None);
                }
                Reply::empty(204)
            }
            ("GET", ["project", pid, "build", build, "output", rest @ ..]) if safe_id(pid) && safe_build(build) && !rest.is_empty() => {
                let file = rest.join("/");
                if !safe_rel(&file) {
                    return Reply::empty(404);
                }
                let local = self.build_dir(pid, build).join(&file);
                if local.is_file() {
                    return serve_file(&local, &file, hdr("range"));
                }
                if self.docker_up() {
                    // Docker engine: the container keeps the outputs
                    let mut h = vec![];
                    if let Some(r) = hdr("range") {
                        h.push(("Range".to_string(), r.to_string()));
                    }
                    return self.docker_fetch_h("GET", &format!("/project/{pid}/build/{build}/output/{file}"), None, &h).unwrap_or_else(|e| Reply::text(502, &e));
                }
                Reply::empty(404)
            }
            ("GET", ["project", pid, "sync", kind]) if safe_id(pid) && (*kind == "code" || *kind == "pdf") => self.synctex(pid, kind, &q, query),
            (_, ["project", pid, "wordcount"]) if safe_id(pid) => self.wordcount(pid, q.get("file").map(String::as_str).unwrap_or("main.tex"), if body.is_empty() { None } else { Some(&body) }, query),
            _ => Reply::text(404, "not found"),
        }
    }

    // ------------------------------------------------------------------ compile

    fn compile(&self, pid: &str, body: &[u8]) -> Reply {
        let Ok(req) = serde_json::from_slice::<Value>(body) else { return Reply::text(400, "bad request") };
        let engines = match self.candidates() {
            Ok(e) => e,
            Err(msg) => {
                self.status.lock().unwrap().message = Some(msg.clone());
                return Reply::json(200, json!({"compile": {"status": "unavailable", "error": msg, "outputFiles": []}}));
            }
        };
        let incremental = req["compile"]["options"]["syncType"] == "incremental";
        let t = Instant::now();
        self.status.lock().unwrap().compiling += 1;
        let mut last = Reply::json(200, json!({"compile": {"status": "error", "outputFiles": []}}));
        for engine in engines {
            // a project's incremental state belongs to the engine that did the full sync
            if incremental && engine != Engine::Cloud && self.synced_on.lock().unwrap().get(pid) != Some(&engine) {
                last = Reply::json(409, json!({"compile": {"status": "conflict"}}));
                break;
            }
            let r = match engine {
                Engine::Native => self.compile_native(pid, &req),
                Engine::Docker => self.compile_docker(pid, &req),
                Engine::Cloud => self.compile_cloud(pid, &req),
            };
            match r {
                Ok(reply) => {
                    if reply.status == 200 || reply.status == 500 {
                        self.synced_on.lock().unwrap().insert(pid.to_string(), engine);
                    }
                    let st = serde_json::from_slice::<Value>(&reply.body).ok().and_then(|v| v["compile"]["status"].as_str().map(String::from));
                    let mut s = self.status.lock().unwrap();
                    s.last_engine = Some(engine);
                    s.last_status = st;
                    s.last_ms = Some(t.elapsed().as_millis() as u64);
                    s.message = None;
                    last = reply;
                    break;
                }
                // engine unusable right now (e.g. offline) → next candidate
                Err(e) => {
                    self.status.lock().unwrap().message = Some(e.clone());
                    last = Reply::json(200, json!({"compile": {"status": "unavailable", "error": e, "outputFiles": []}}));
                }
            }
        }
        self.status.lock().unwrap().compiling -= 1;
        last
    }

    fn write_resources(&self, pid: &str, req: &Value, full: bool) -> Result<(), String> {
        let dir = self.compile_dir(pid);
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let resources = req["compile"]["resources"].as_array().cloned().unwrap_or_default();
        let mut inputs: HashSet<String> = HashSet::new();
        let blobs = self.dir(pid).join("blobs");
        for r in &resources {
            let Some(path) = r["path"].as_str() else { continue };
            if !safe_rel(path) {
                continue;
            }
            inputs.insert(path.to_string());
            let dest = dir.join(path);
            if let Some(parent) = dest.parent() {
                fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            if let Some(content) = r["content"].as_str() {
                if fs::read(&dest).ok().as_deref() != Some(content.as_bytes()) {
                    write_atomic(&dest, content.as_bytes())?;
                }
            } else if let Some(u) = r["url"].as_str() {
                // binaries: hash-in-path signed URLs (…/internal/blob/<hash>?…) → cache by hash
                let hash = u.split('?').next().unwrap_or("").rsplit('/').next().unwrap_or("").to_string();
                let cached = blobs.join(&hash);
                if !(hash.len() >= 40 && safe_id(&hash) && cached.is_file()) {
                    let bytes = download(u)?;
                    fs::create_dir_all(&blobs).map_err(|e| e.to_string())?;
                    if hash.len() >= 40 && safe_id(&hash) {
                        write_atomic(&cached, &bytes)?;
                    } else {
                        write_atomic(&dest, &bytes)?;
                        continue;
                    }
                }
                let _ = fs::remove_file(&dest);
                if fs::hard_link(&cached, &dest).is_err() {
                    fs::copy(&cached, &dest).map_err(|e| e.to_string())?;
                }
            }
        }
        if full {
            // like clsi's full sync: drop inputs that no longer exist, keep generated files/caches
            remove_stale(&dir, &dir, &inputs);
            let list: Vec<&String> = inputs.iter().collect();
            write_atomic(&self.dir(pid).join("inputs.json"), &serde_json::to_vec(&list).unwrap())?;
            let state = req["compile"]["options"]["syncState"].as_str().unwrap_or("");
            write_atomic(&self.dir(pid).join("sync-state"), state.as_bytes())?;
        }
        Ok(())
    }

    fn compile_native(&self, pid: &str, req: &Value) -> Result<Reply, String> {
        let tex = (self.deps.native)().ok_or("TeX Live is not installed")?;
        let _g = self.lock(pid);
        let _guard = _g.lock().unwrap();
        let opts = &req["compile"]["options"];
        let incremental = opts["syncType"] == "incremental";
        let state_file = self.dir(pid).join("sync-state");
        if incremental && fs::read_to_string(&state_file).ok().as_deref() != opts["syncState"].as_str() {
            return Ok(Reply::json(409, json!({"compile": {"status": "conflict"}})));
        }
        let t_sync = Instant::now();
        self.write_resources(pid, req, !incremental)?;
        let sync_ms = t_sync.elapsed().as_millis() as u64;
        let dir = self.compile_dir(pid);
        let root = req["compile"]["rootResourcePath"].as_str().unwrap_or("main.tex");
        if !safe_rel(root) || !dir.join(root).is_file() {
            return Ok(Reply::json(200, json!({"compile": {"status": "failure", "error": "main file not found", "outputFiles": []}})));
        }
        let compiler = opts["compiler"].as_str().unwrap_or("pdflatex");
        let Some(flag) = COMPILER_FLAGS.iter().find(|(c, _)| *c == compiler).map(|(_, f)| *f) else {
            return Ok(Reply::text(400, "unknown compiler"));
        };
        // draft mode (clsi DraftModeManager): graphics as boxes
        if opts["draft"].as_bool() == Some(true) {
            let p = dir.join(root);
            if let Ok(src) = fs::read_to_string(&p) {
                if !src.starts_with("\\PassOptionsToPackage{draft}") {
                    let _ = fs::write(&p, format!("\\PassOptionsToPackage{{draft}}{{graphicx}}\\PassOptionsToPackage{{draft}}{{graphics}}{src}"));
                }
            }
        }
        // clsi deletes the previous outputs so latexmk always runs the primary rule ($go_mode = 3)
        for f in ["output.pdf", "output.log", "output.synctex.gz", "output.dvi", "output.xdv"] {
            let _ = fs::remove_file(dir.join(f));
        }
        let d = dir.to_string_lossy().to_string();
        // clsi runs latexmk on the generated .tex of Rtex/Rmd/md/Rnw roots
        let main = ["Rtex", "Rmd", "Rnw", "md"]
            .iter()
            .find_map(|e| root.strip_suffix(&format!(".{e}")).map(|stem| format!("{stem}.tex")))
            .unwrap_or_else(|| root.to_string());
        let system_rc = tex.env.iter().find(|(k, _)| k == "LATEXMKRCSYS").map(|(_, v)| v.as_str());
        let shell_escape = CompileSettings::load(&self.deps.data_dir).shell_escape_allowed(pid);
        let args = latexmk_args(&d, &main, flag, opts, system_rc, shell_escape);
        let timeout = Duration::from_secs(opts["timeout"].as_u64().unwrap_or(240).clamp(10, 600));
        self.stopped.lock().unwrap().remove(pid);
        let t = Instant::now();
        let mut cmd = Command::new(&tex.latexmk);
        cmd.args(&args).current_dir(&dir).env_clear().stdin(Stdio::null()).process_group(0);
        for (k, v) in &tex.env {
            cmd.env(k, v);
        }
        if !tex.env.iter().any(|(k, _)| k == "HOME") {
            if let Some(h) = std::env::var_os("HOME") {
                cmd.env("HOME", h);
            }
        }
        let out_log = fs::File::create(self.dir(pid).join("latexmk.out")).map_err(|e| e.to_string())?;
        cmd.stdout(out_log.try_clone().map_err(|e| e.to_string())?).stderr(out_log);
        let mut child = cmd.spawn().map_err(|e| format!("latexmk: {e}"))?;
        let pgid = child.id() as i32;
        self.running.lock().unwrap().insert(pid.to_string(), pgid);
        let mut timed_out = false;
        loop {
            match child.try_wait() {
                Ok(Some(_)) => break,
                Ok(None) if t.elapsed() > timeout => {
                    timed_out = true;
                    kill_group(pgid);
                    let _ = child.wait();
                    break;
                }
                Ok(None) => std::thread::sleep(Duration::from_millis(50)),
                Err(_) => break,
            }
        }
        self.running.lock().unwrap().remove(pid);
        let compile_ms = t.elapsed().as_millis() as u64;
        let terminated = self.stopped.lock().unwrap().remove(pid);
        let build = new_build_id();
        let inputs: HashSet<String> = fs::read(self.dir(pid).join("inputs.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        let outputs = collect_outputs(&dir, &inputs);
        let bdir = self.build_dir(pid, &build);
        let mut files = vec![];
        for rel in &outputs {
            let dest = bdir.join(rel);
            if let Some(p) = dest.parent() {
                let _ = fs::create_dir_all(p);
            }
            if fs::hard_link(dir.join(rel), &dest).is_err() {
                let _ = fs::copy(dir.join(rel), &dest);
            }
            let size = fs::metadata(&dest).map(|m| m.len()).unwrap_or(0);
            let ext = Path::new(rel).extension().map(|e| e.to_string_lossy().into_owned()).unwrap_or_default();
            let mut f = json!({"path": rel, "type": ext, "build": build});
            if rel == "output.pdf" {
                f["size"] = json!(size);
            }
            files.push(f);
        }
        prune_builds(&self.dir(pid).join("output"), &build, 2);
        let has_pdf = outputs.iter().any(|p| p == "output.pdf");
        let status = if terminated {
            "terminated"
        } else if timed_out {
            "timedout"
        } else if has_pdf {
            "success"
        } else {
            "failure"
        };
        let body = json!({"compile": {
            "status": status, "error": null, "buildId": build, "outputFiles": files,
            "timings": {"sync": sync_ms, "compile": compile_ms, "compileE2E": sync_ms + compile_ms},
            "stats": {"pdf-size": fs::metadata(bdir.join("output.pdf")).map(|m| m.len()).unwrap_or(0)},
        }});
        Ok(Reply::json(if status == "success" { 200 } else { 200 }, body))
    }

    fn stop(&self, pid: &str) {
        if let Some(pg) = self.running.lock().unwrap().get(pid).copied() {
            self.stopped.lock().unwrap().insert(pid.to_string());
            kill_group(pg);
        }
        if self.docker_up() {
            let _ = self.docker_fetch("POST", &format!("/project/{pid}/compile/stop"), None);
        }
        if self.synced_on.lock().unwrap().get(pid) == Some(&Engine::Cloud) {
            if let Some(c) = (self.deps.cloud)() {
                let _ = c.raw("POST", &format!("/project/{pid}/compile/stop"), Some(("application/json", b"{}")));
            }
        }
    }

    // ------------------------------------------------------------------ synctex / wordcount

    fn synctex(&self, pid: &str, kind: &str, q: &HashMap<String, String>, raw_query: &str) -> Reply {
        match self.synced_on.lock().unwrap().get(pid).copied() {
            Some(Engine::Docker) => return self.docker_fetch("GET", &format!("/project/{pid}/sync/{kind}?{raw_query}"), None).unwrap_or_else(|e| Reply::text(502, &e)),
            Some(Engine::Cloud) => {
                let Some(c) = (self.deps.cloud)() else { return Reply::empty(404) };
                return match c.raw("GET", &format!("/project/{pid}/sync/{kind}?{raw_query}"), None) {
                    Ok((s, ct, b)) => Reply { status: s, ctype: ct, body: b, headers: vec![], file: None },
                    Err(e) => Reply::text(502, &e.to_string()),
                };
            }
            _ => {}
        }
        let Some(tex) = (self.deps.native)() else { return Reply::empty(404) };
        let dir = self.compile_dir(pid);
        let pdf = match q.get("buildId").filter(|b| safe_build(b)) {
            Some(b) if self.build_dir(pid, b).join("output.synctex.gz").is_file() => self.build_dir(pid, b).join("output.pdf"),
            _ => dir.join("output.pdf"),
        };
        if !pdf.with_file_name("output.synctex.gz").is_file() {
            return Reply::empty(404);
        }
        let synctex = tex.latexmk.with_file_name("synctex");
        let args: Vec<String> = if kind == "code" {
            let file = q.get("file").cloned().unwrap_or_default();
            if !safe_rel(&file) {
                return Reply::text(400, "bad file");
            }
            let line = q.get("line").and_then(|l| l.parse::<u64>().ok()).unwrap_or(1);
            let col = q.get("column").and_then(|l| l.parse::<i64>().ok()).unwrap_or(0);
            vec!["view".into(), "-i".into(), format!("{line}:{col}:{}", dir.join(&file).display()), "-o".into(), pdf.display().to_string()]
        } else {
            let page = q.get("page").and_then(|l| l.parse::<u64>().ok()).unwrap_or(1);
            let h = q.get("h").and_then(|l| l.parse::<f64>().ok()).unwrap_or(0.0);
            let v = q.get("v").and_then(|l| l.parse::<f64>().ok()).unwrap_or(0.0);
            vec!["edit".into(), "-o".into(), format!("{page}:{h}:{v}:{}", pdf.display())]
        };
        let mut cmd = Command::new(synctex);
        cmd.args(&args).current_dir(&dir).env_clear();
        for (k, v) in &tex.env {
            cmd.env(k, v);
        }
        let out = match cmd.output() {
            Ok(o) => String::from_utf8_lossy(&o.stdout).into_owned(),
            Err(e) => return Reply::text(500, &e.to_string()),
        };
        if kind == "code" {
            Reply::json(200, json!({"pdf": parse_synctex_view(&out)}))
        } else {
            Reply::json(200, json!({"code": parse_synctex_edit(&out, &dir)}))
        }
    }

    fn wordcount(&self, pid: &str, file: &str, body: Option<&[u8]>, raw_query: &str) -> Reply {
        if !safe_arg_rel(file) {
            return Reply::text(400, "bad file");
        }
        let engine = self.synced_on.lock().unwrap().get(pid).copied();
        let engine = match (engine, body) {
            (Some(e), _) => e,
            (None, Some(_)) => match self.candidates() {
                Ok(c) => c[0],
                Err(e) => return Reply::text(503, &e),
            },
            (None, None) => return Reply::empty(404),
        };
        match engine {
            Engine::Docker => {
                let b = body.map(|b| self.rewrite_for_docker(b));
                self.docker_fetch(if body.is_some() { "POST" } else { "GET" }, &format!("/project/{pid}/wordcount?{raw_query}"), b.as_deref()).unwrap_or_else(|e| Reply::text(502, &e))
            }
            Engine::Cloud => {
                let Some(c) = (self.deps.cloud)() else { return Reply::empty(404) };
                match c.raw("GET", &format!("/project/{pid}/wordcount?rootResourcePath={}", url::form_urlencoded::byte_serialize(file.as_bytes()).collect::<String>()), None) {
                    Ok((s, ct, b)) => Reply { status: s, ctype: ct, body: b, headers: vec![], file: None },
                    Err(e) => Reply::text(502, &e.to_string()),
                }
            }
            Engine::Native => {
                let Some(tex) = (self.deps.native)() else { return Reply::empty(404) };
                if let Some(b) = body {
                    let Ok(req) = serde_json::from_slice::<Value>(b) else { return Reply::text(400, "bad request") };
                    let _g = self.lock(pid);
                    let _guard = _g.lock().unwrap();
                    if let Err(e) = self.write_resources(pid, &req, true) {
                        return Reply::text(500, &e);
                    }
                    self.synced_on.lock().unwrap().insert(pid.to_string(), Engine::Native);
                }
                let dir = self.compile_dir(pid);
                let Some(target) = wordcount_target(&dir, file) else { return Reply::text(400, "bad file") };
                let mut cmd = Command::new(tex.latexmk.with_file_name("texcount"));
                // absolute path: never parsed as a texcount option
                cmd.args(["-nocol", "-inc"]).arg(&target).current_dir(&dir).env_clear();
                for (k, v) in &tex.env {
                    cmd.env(k, v);
                }
                match cmd.output() {
                    Ok(o) => Reply::json(200, json!({"texcount": parse_texcount(&String::from_utf8_lossy(&o.stdout))})),
                    Err(e) => Reply::text(500, &e.to_string()),
                }
            }
        }
    }

    // ------------------------------------------------------------------ docker engine

    fn docker_name(&self) -> String {
        format!("cloudleaf-compile-{}", self.port)
    }
    fn docker_port(&self) -> u16 {
        self.port + 1
    }
    fn docker_up(&self) -> bool {
        self.status.lock().unwrap().docker_container
    }
    fn rewrite_for_docker(&self, body: &[u8]) -> Vec<u8> {
        let from = format!("http://127.0.0.1:{}/", self.deps.local_port);
        let to = format!("http://host.docker.internal:{}/", self.deps.local_port);
        String::from_utf8_lossy(body).replace(&from, &to).into_bytes()
    }

    fn ensure_docker(&self) -> Result<(), String> {
        *self.docker_last_use.lock().unwrap() = Some(Instant::now());
        let (docker, image) = (self.deps.docker)().ok_or("Docker is not running")?;
        if self.docker_up() && http_get(&format!("http://127.0.0.1:{}/health", self.docker_port())).is_ok() {
            return Ok(());
        }
        let _ = Command::new(&docker).args(["rm", "-f", &self.docker_name()]).stdout(Stdio::null()).stderr(Stdio::null()).status();
        let st = Command::new(&docker)
            .args(["run", "-d", "--rm", "--platform", "linux/amd64", "--name", &self.docker_name(), "-p", &format!("127.0.0.1:{}:8080", self.docker_port()), &image])
            .env("PATH", crate::server::child_path(None))
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .output()
            .map_err(|e| e.to_string())?;
        if !st.status.success() {
            return Err(format!("docker run failed: {}", String::from_utf8_lossy(&st.stderr).trim()));
        }
        self.status.lock().unwrap().docker_container = true;
        let t = Instant::now();
        while t.elapsed() < Duration::from_secs(180) {
            if http_get(&format!("http://127.0.0.1:{}/health", self.docker_port())).is_ok() {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(300));
        }
        Err("the compile container did not become healthy".into())
    }

    fn docker_fetch(&self, method: &str, path: &str, body: Option<&[u8]>) -> Result<Reply, String> {
        self.docker_fetch_h(method, path, body, &[])
    }
    fn docker_fetch_h(&self, method: &str, path: &str, body: Option<&[u8]>, headers: &[(String, String)]) -> Result<Reply, String> {
        *self.docker_last_use.lock().unwrap() = Some(Instant::now());
        let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(900)).build();
        let mut req = agent.request(method, &format!("http://127.0.0.1:{}{path}", self.docker_port()));
        for (k, v) in headers {
            req = req.set(k, v);
        }
        let res = match body {
            Some(b) => req.set("Content-Type", "application/json").send_bytes(b),
            None => req.call(),
        };
        let r = match res {
            Ok(r) => r,
            Err(ureq::Error::Status(_, r)) => r,
            Err(e) => return Err(e.to_string()),
        };
        let mut out = Reply { status: r.status(), ctype: r.content_type().to_string(), body: vec![], headers: vec![], file: None };
        for h in ["content-range", "accept-ranges", "etag"] {
            if let Some(v) = r.header(h) {
                out.headers.push((h.into(), v.into()));
            }
        }
        r.into_reader().read_to_end(&mut out.body).map_err(|e| e.to_string())?;
        Ok(out)
    }

    fn compile_docker(&self, pid: &str, req: &Value) -> Result<Reply, String> {
        self.ensure_docker()?;
        let body = self.rewrite_for_docker(&serde_json::to_vec(req).unwrap());
        self.docker_fetch("POST", &format!("/project/{pid}/compile"), Some(&body))
    }

    /// Stop the container after the idle timeout (called periodically).
    pub fn reap(&self) {
        let idle = self.docker_last_use.lock().unwrap().is_some_and(|t| t.elapsed() > self.deps.idle);
        if idle && self.docker_up() {
            self.stop_docker();
        }
    }
    pub fn stop_docker(&self) {
        if let Some((docker, _)) = (self.deps.docker)() {
            let _ = Command::new(docker).args(["rm", "-f", &self.docker_name()]).stdout(Stdio::null()).stderr(Stdio::null()).status();
        }
        self.status.lock().unwrap().docker_container = false;
        self.synced_on.lock().unwrap().retain(|_, e| *e != Engine::Docker);
    }

    // ------------------------------------------------------------------ cloud engine

    fn compile_cloud(&self, pid: &str, req: &Value) -> Result<Reply, String> {
        let client = (self.deps.cloud)().ok_or("not signed in to Cloudleaf Cloud")?;
        (self.deps.flush_cloud)(pid)?;
        let o = &req["compile"]["options"];
        let body = json!({
            "draft": o["draft"].as_bool().unwrap_or(false),
            "check": o["check"].as_str().unwrap_or("silent"),
            "stopOnFirstError": o["stopOnFirstError"].as_bool().unwrap_or(false),
            "incrementalCompilesEnabled": true,
        });
        let (status, _, bytes) = client.raw("POST", &format!("/project/{pid}/compile"), Some(("application/json", &serde_json::to_vec(&body).unwrap()))).map_err(|e| e.to_string())?;
        if status != 200 {
            return Err(format!("cloud compile: HTTP {status}"));
        }
        let fr: Value = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
        let build = fr["buildId"].as_str().map(String::from).filter(|b| safe_build(b)).unwrap_or_else(new_build_id);
        let bdir = self.build_dir(pid, &build);
        let mut files = vec![];
        for f in fr["outputFiles"].as_array().into_iter().flatten() {
            let (Some(path), Some(url)) = (f["path"].as_str(), f["url"].as_str()) else { continue };
            if !safe_rel(path) || !url.starts_with('/') {
                continue;
            }
            let Ok((200, _, data)) = client.raw("GET", url, None) else { continue };
            let dest = bdir.join(path);
            if let Some(p) = dest.parent() {
                let _ = fs::create_dir_all(p);
            }
            write_atomic(&dest, &data)?;
            let mut o = json!({"path": path, "type": f["type"], "build": build});
            if path == "output.pdf" {
                o["size"] = json!(data.len());
            }
            files.push(o);
        }
        prune_builds(&self.dir(pid).join("output"), &build, 2);
        Ok(Reply::json(200, json!({"compile": {"status": fr["status"], "buildId": build, "outputFiles": files, "timings": fr["timings"], "stats": fr["stats"]}})))
    }
}

/// The file texcount reads: `file` (already [`safe_arg_rel`]) inside `dir`, resolved through any
/// symlinks, must stay inside `dir` and be a regular file. Returned as an absolute path.
fn wordcount_target(dir: &Path, file: &str) -> Option<PathBuf> {
    if !safe_arg_rel(file) {
        return None;
    }
    let base = dir.canonicalize().ok()?;
    let target = dir.join(file).canonicalize().ok()?;
    (target.starts_with(&base) && target.is_file()).then_some(target)
}

fn kill_group(pgid: i32) {
    let _ = Command::new("/bin/kill").args(["-KILL", &format!("-{pgid}")]).stdout(Stdio::null()).stderr(Stdio::null()).status();
}

fn http_get(url: &str) -> Result<(), String> {
    ureq::AgentBuilder::new().timeout(Duration::from_secs(2)).build().get(url).call().map(|_| ()).map_err(|e| e.to_string())
}

fn download(url: &str) -> Result<Vec<u8>, String> {
    let r = ureq::AgentBuilder::new().timeout(Duration::from_secs(300)).build().get(url).call().map_err(|e| format!("downloading a project file: {e}"))?;
    let mut b = vec![];
    r.into_reader().take(1 << 31).read_to_end(&mut b).map_err(|e| e.to_string())?;
    Ok(b)
}

fn write_atomic(dest: &Path, bytes: &[u8]) -> Result<(), String> {
    let tmp = dest.with_file_name(format!(".cl-tmp-{}", crate::server::random_hex(6)));
    fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
    fs::rename(&tmp, dest).map_err(|e| e.to_string())
}

fn is_generated(rel: &str) -> bool {
    let name = rel.rsplit('/').next().unwrap_or(rel);
    name.starts_with("output.")
        || rel.split('/').any(|s| s.starts_with("_minted") || s == "svg-inkscape" || s.starts_with(".cl-tmp-"))
        || KEEP_EXT.iter().any(|e| name.ends_with(&format!(".{e}")))
}

fn remove_stale(root: &Path, dir: &Path, inputs: &HashSet<String>) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        let rel = p.strip_prefix(root).unwrap().to_string_lossy().to_string();
        let Ok(ft) = e.file_type() else { continue };
        if ft.is_dir() {
            remove_stale(root, &p, inputs);
            let _ = fs::remove_dir(&p); // only if empty
        } else if !inputs.contains(&rel) && !is_generated(&rel) {
            let _ = fs::remove_file(&p);
        }
    }
}

/// Every file in the compile dir that is not an input (clsi OutputFileFinder), output.* first.
fn collect_outputs(dir: &Path, inputs: &HashSet<String>) -> Vec<String> {
    let mut out = vec![];
    fn walk(root: &Path, d: &Path, inputs: &HashSet<String>, out: &mut Vec<String>) {
        let Ok(rd) = fs::read_dir(d) else { return };
        for e in rd.flatten() {
            let p = e.path();
            let rel = p.strip_prefix(root).unwrap().to_string_lossy().to_string();
            match e.file_type() {
                Ok(t) if t.is_dir() => walk(root, &p, inputs, out),
                Ok(t) if t.is_file() && !inputs.contains(&rel) && !rel.contains(".cl-tmp-") => out.push(rel),
                _ => {}
            }
        }
    }
    walk(dir, dir, inputs, &mut out);
    out.sort_by_key(|p| (!p.starts_with("output."), p.clone()));
    out
}

fn prune_builds(out: &Path, keep: &str, n: usize) {
    let Ok(rd) = fs::read_dir(out) else { return };
    let mut builds: Vec<(std::time::SystemTime, PathBuf)> =
        rd.flatten().filter(|e| e.file_name() != keep).filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path()))).collect();
    builds.sort();
    let excess = builds.len().saturating_sub(n.saturating_sub(1));
    for (_, p) in builds.into_iter().take(excess) {
        let _ = fs::remove_dir_all(p);
    }
}

fn serve_file(path: &Path, name: &str, range: Option<&str>) -> Reply {
    let Ok(mut f) = fs::File::open(path) else { return Reply::empty(404) };
    let size = f.metadata().map(|m| m.len()).unwrap_or(0);
    let ctype = content_type(name).to_string();
    match parse_range(range, size) {
        Err(()) => Reply { status: 416, ctype, body: vec![], headers: vec![("content-range".into(), format!("bytes */{size}"))], file: None },
        Ok(None) => Reply { status: 200, ctype, body: vec![], headers: vec![("accept-ranges".into(), "bytes".into())], file: Some(f) },
        Ok(Some((off, len))) => {
            let mut b = vec![0u8; len as usize];
            if f.seek(SeekFrom::Start(off)).is_err() || f.read_exact(&mut b).is_err() {
                return Reply::empty(500);
            }
            Reply {
                status: 206,
                ctype,
                body: b,
                headers: vec![("content-range".into(), format!("bytes {off}-{}/{size}", off + len - 1)), ("accept-ranges".into(), "bytes".into())],
                file: None,
            }
        }
    }
}

/// Start the runner on 127.0.0.1:`port` (one thread per request) plus the Docker idle reaper.
pub fn spawn_runner(port: u16, deps: RunnerDeps) -> Result<Arc<Runner>, String> {
    let server = tiny_http::Server::http(("127.0.0.1", port)).map_err(|e| format!("compile runner on port {port}: {e}"))?;
    let runner = Arc::new(Runner {
        deps,
        port,
        status: Mutex::new(RunnerStatus::default()),
        running: Mutex::new(HashMap::new()),
        stopped: Mutex::new(HashSet::new()),
        locks: Mutex::new(HashMap::new()),
        synced_on: Mutex::new(HashMap::new()),
        docker_last_use: Mutex::new(None),
    });
    // a container left behind by a crashed previous run
    if let Some((docker, _)) = (runner.deps.docker)() {
        let _ = Command::new(docker).args(["rm", "-f", &runner.docker_name()]).stdout(Stdio::null()).stderr(Stdio::null()).status();
    }
    let r2 = runner.clone();
    std::thread::Builder::new()
        .name("compile-runner".into())
        .spawn(move || {
            for mut req in server.incoming_requests() {
                let r = r2.clone();
                std::thread::spawn(move || {
                    let headers: Vec<(String, String)> = req.headers().iter().map(|h| (h.field.as_str().as_str().to_string(), h.value.as_str().to_string())).collect();
                    let ok = headers.iter().any(|(k, v)| k.eq_ignore_ascii_case(TOKEN_HEADER) && !r.deps.token.is_empty() && ct_eq(v.as_bytes(), r.deps.token.as_bytes()));
                    let reply = if !ok {
                        Reply::text(403, "forbidden")
                    } else {
                        let mut body = vec![];
                        let _ = req.as_reader().take(512 * 1024 * 1024).read_to_end(&mut body);
                        r.handle(req.method().as_str(), req.url(), &headers, body)
                    };
                    let mut hs = vec![];
                    if let Ok(h) = tiny_http::Header::from_bytes("Content-Type", reply.ctype.as_bytes()) {
                        hs.push(h);
                    }
                    for (k, v) in &reply.headers {
                        if let Ok(h) = tiny_http::Header::from_bytes(k.as_bytes(), v.as_bytes()) {
                            hs.push(h);
                        }
                    }
                    let _ = match reply.file {
                        Some(f) => {
                            let mut resp = tiny_http::Response::from_file(f).with_status_code(reply.status);
                            for h in hs {
                                resp.add_header(h);
                            }
                            req.respond(resp)
                        }
                        None => {
                            let mut resp = tiny_http::Response::from_data(reply.body).with_status_code(reply.status);
                            for h in hs {
                                resp.add_header(h);
                            }
                            req.respond(resp)
                        }
                    };
                });
            }
        })
        .map_err(|e| e.to_string())?;
    let r3 = Arc::downgrade(&runner);
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(30));
        match r3.upgrade() {
            Some(r) => r.reap(),
            None => break,
        }
    });
    Ok(runner)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn synctex_parsing_matches_clsi() {
        let view = "This is SyncTeX command line utility, version 1.5\nSyncTeX result begin\nOutput:/c/output.pdf\nPage:1\nx:1\ny:2\nh:133.77\nv:134.76\nW:343.71\nH:9.95\nbefore:\nOutput:/c/output.pdf\nPage:2\nh:10\nv:20\nW:1\nH:2\nSyncTeX result end\n";
        let r = parse_synctex_view(view);
        assert_eq!(r.len(), 2);
        assert_eq!(r[0], json!({"page":1,"h":133.77,"v":134.76,"width":343.71,"height":9.95}));
        let edit = "SyncTeX result begin\nOutput:/c/output.pdf\nInput:/c/compile/./chapters/intro.tex\nLine:12\nColumn:-1\nOffset:0\nContext:\nSyncTeX result end\n";
        let r = parse_synctex_edit(edit, Path::new("/c/compile"));
        assert_eq!(r[0], json!({"file":"chapters/intro.tex","line":12,"column":-1}));
    }

    #[test]
    fn texcount_parsing() {
        let out = "Encoding: utf8\nWords in text: 120\nWords in headers: 7\nWords outside text (captions, etc.): 3\nNumber of headers: 2\nNumber of floats/tables/figures: 1\nNumber of math inlines: 4\nNumber of math displayed: 1\n";
        let r = parse_texcount(out);
        assert_eq!(r["textWords"], 120);
        assert_eq!(r["headWords"], 7);
        assert_eq!(r["outside"], 3);
        assert_eq!(r["headers"], 2);
        assert_eq!(r["elements"], 1);
        assert_eq!(r["mathInline"], 4);
        assert_eq!(r["mathDisplay"], 1);
        assert_eq!(r["encode"], "utf8");
    }

    #[test]
    fn ranges() {
        assert_eq!(parse_range(None, 100), Ok(None));
        assert_eq!(parse_range(Some("bytes=0-9"), 100), Ok(Some((0, 10))));
        assert_eq!(parse_range(Some("bytes=90-"), 100), Ok(Some((90, 10))));
        assert_eq!(parse_range(Some("bytes=-5"), 100), Ok(Some((95, 5))));
        assert_eq!(parse_range(Some("bytes=50-500"), 100), Ok(Some((50, 50))));
        assert_eq!(parse_range(Some("bytes=100-"), 100), Err(()));
    }

    #[test]
    fn path_and_id_validation() {
        assert!(safe_rel("a/b.tex") && !safe_rel("../x") && !safe_rel("/etc/passwd") && !safe_rel("a//b") && !safe_rel("a/./b"));
        assert!(safe_id("6b1443b0c9b9f2b2baf0959c") && !safe_id("../x") && !safe_id(""));
        assert!(safe_build(&new_build_id()) && !safe_build("x-1") && !safe_build("1-2-3"));
        assert!(is_generated("output.pdf") && is_generated("main.aux") && is_generated("_minted-main/x.pyg") && !is_generated("figs/a.png"));
    }

    #[test]
    fn latexmk_argv_is_hardened_by_default() {
        let rc = "/x/Cloudleaf/texlive-2025/latexmk/LatexMk";
        let opts = json!({"compiler": "pdflatex"});
        let a = latexmk_args("/c/compile", "main.tex", "-pdf", &opts, Some(rc), CompileSettings::default().shell_escape_allowed("abc"));
        assert_eq!(a[0], "-norc", "-norc must come first: no project/user latexmkrc is read");
        assert!(a.iter().any(|x| x == "-no-shell-escape"));
        assert!(!a.iter().any(|x| x == "-shell-escape" || x == "-shell-restricted"));
        // the only rc file named anywhere is the app's system rc
        let rcs: Vec<&String> = a.iter().enumerate().filter(|(i, _)| *i > 0 && a[i - 1] == "-r").map(|(_, x)| x).collect();
        assert_eq!(rcs, vec![rc]);
        assert!(!a.iter().any(|x| x.starts_with("-r") && x != "-r" || x.starts_with("-e")));
        assert_eq!(a.last().unwrap(), "/c/compile/main.tex");
        // without a system rc: still -norc, no -r
        let a = latexmk_args("/c/compile", "main.tex", "-pdf", &opts, None, false);
        assert!(a.contains(&"-norc".to_string()) && !a.contains(&"-r".to_string()));
        // flags from the request cannot smuggle options in
        let opts = json!({"flags": ["-shell-escape", "-e", "system('x')", "-file-line-error"]});
        let a = latexmk_args("/c", "m.tex", "-pdf", &opts, Some(rc), false);
        assert!(!a.iter().any(|x| x == "-shell-escape" || x == "-e" || x.contains("system")));
        assert!(a.contains(&"-file-line-error".to_string()));
    }

    #[test]
    fn shell_escape_is_a_per_project_opt_in() {
        let tmp = std::env::temp_dir().join(format!("cl-compile-settings-{}", new_build_id()));
        assert!(!CompileSettings::load(&tmp).shell_escape_allowed("abc"));
        let mut s = CompileSettings::load(&tmp);
        s.set_shell_escape("abc", true);
        s.set_shell_escape("abc", true);
        s.save(&tmp).unwrap();
        let s = CompileSettings::load(&tmp);
        assert!(s.shell_escape_allowed("abc") && !s.shell_escape_allowed("def"));
        assert_eq!(s.shell_escape.len(), 1);
        let a = latexmk_args("/c", "m.tex", "-pdf", &json!({}), None, s.shell_escape_allowed("abc"));
        assert!(a.contains(&"-shell-escape".to_string()) && !a.contains(&"-no-shell-escape".to_string()) && a[0] == "-norc");
        let mut s = s;
        s.set_shell_escape("abc", false);
        s.save(&tmp).unwrap();
        assert!(!CompileSettings::load(&tmp).shell_escape_allowed("abc"));
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn wordcount_file_cannot_be_an_option_or_escape() {
        for bad in ["-out=/tmp/pwned", "a/-out=x", "-", "--", "../x.tex", "/etc/passwd", "a//b.tex", "", "a\\b"] {
            assert!(!safe_arg_rel(bad), "{bad:?} must be rejected");
        }
        for ok in ["main.tex", "chapters/intro.tex", "a-b/c-d.tex", "x.-y.tex"] {
            assert!(safe_arg_rel(ok), "{ok:?} must be accepted");
        }
        let tmp = std::env::temp_dir().join(format!("cl-wordcount-{}", new_build_id()));
        let dir = tmp.join("compile");
        fs::create_dir_all(dir.join("sub")).unwrap();
        fs::write(dir.join("main.tex"), "hi").unwrap();
        fs::write(dir.join("sub/b.tex"), "hi").unwrap();
        fs::write(tmp.join("outside.tex"), "secret").unwrap();
        std::os::unix::fs::symlink(tmp.join("outside.tex"), dir.join("link.tex")).unwrap();
        let t = wordcount_target(&dir, "main.tex").unwrap();
        assert!(t.is_absolute() && t.ends_with("compile/main.tex"));
        assert!(wordcount_target(&dir, "sub/b.tex").is_some());
        assert!(wordcount_target(&dir, "-out=main.tex").is_none());
        assert!(wordcount_target(&dir, "missing.tex").is_none());
        assert!(wordcount_target(&dir, "sub").is_none(), "directories are not counted");
        assert!(wordcount_target(&dir, "link.tex").is_none(), "symlinks out of the compile dir are refused");
        let _ = fs::remove_dir_all(&tmp);
    }
}
