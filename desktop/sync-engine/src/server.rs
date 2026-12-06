//! Local Cloudleaf server supervisor + the loopback AI proxy.
//!
//! The local server is the repo's own Worker run by workerd directly (config assembled once per start by
//! Miniflare in desktop/local-server/prepare.mjs; D1/R2/DO persisted under the app's data dir in the
//! `wrangler dev --persist-to` layout; compiles through the app's compile runner, crate::compile), bound
//! to 127.0.0.1 in dev-login mode as the cloud account's owner email. Node is only used transiently at
//! start (config, bundle, migrations). Config is generated from the repo's
//! wrangler.jsonc by `desktop/local-server/gen-config.mjs` so it never drifts from production.
//!
//! Two ways to get there:
//! * **server kit** (packaged app): `Cloudleaf.app/Contents/Resources/server-kit` holds a prebuilt
//!   workerd config with fixed-width placeholders, the frontend assets, a migrated seed database and the
//!   migrations (built by `desktop/scripts/build-server-kit.mjs`); `Contents/MacOS/workerd` runs it. No
//!   Node, npm or source checkout needed — see [`ServerKit`].
//! * **checkout** (development): Node runs gen-config.mjs, `wrangler d1 migrations apply` and
//!   prepare.mjs against a source checkout on every start.
//!
//! Peer authentication: dev-login mode makes every request the owner, so the Worker
//! (desktop/local-server/entry.ts) also requires the per-launch [`ServerConfig::session_token`] on every
//! request — header [`LOCAL_HEADER`] / cookie [`LOCAL_COOKIE`] from the app's own clients
//! ([`local_auth`]), and a one-time bootstrap URL ([`bootstrap_url`]) that gives the app's webview an
//! HttpOnly cookie.
use crate::api::{Client, CookieSource};
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

#[derive(Debug, Clone)]
pub struct ServerConfig {
    /// Checkout of the Cloudleaf repo (worker source, node_modules, frontend/dist). Unused with a kit.
    pub repo: PathBuf,
    /// Prebuilt server kit directory (packaged app); takes precedence over `repo`.
    pub kit: Option<PathBuf>,
    /// ~/Library/Application Support/Cloudleaf
    pub data_dir: PathBuf,
    pub port: u16,
    pub ai_proxy_port: u16,
    /// Loopback port of the app's compile runner (crate::compile); the Worker's CompilerDO calls it.
    pub compile_port: u16,
    /// Per-launch secret the Worker must send to the compile runner.
    pub compile_token: String,
    /// Per-launch secret every request to the local server must carry (see [`new_session_token`]).
    pub session_token: String,
    pub owner_email: String,
}

/// Cookie / header names the local Worker accepts the session token in (desktop/local-server/entry.ts).
pub const LOCAL_COOKIE: &str = "cl_local";
pub const LOCAL_HEADER: &str = "x-cloudleaf-local";

/// 32 random bytes (CSPRNG), hex.
pub fn new_session_token() -> String {
    random_hex(32)
}

/// Auth for the app's own HTTP clients of the local server ([`Client`] sends it as its `Cookie`).
pub fn local_auth(token: &str) -> CookieSource {
    let c = format!("{LOCAL_COOKIE}={token}");
    Arc::new(move || Some(c.clone()))
}

/// Client for the local server at `base` carrying the session token.
pub fn local_client(base: &str, token: &str) -> Client {
    Client::new(base, Some(local_auth(token)))
}

/// URL that gives a webview the session cookie and then lands on `base` + `path` (`/project/…?…`).
/// Path-based so a page can append its own path to it.
pub fn bootstrap_url(base: &str, token: &str, path: &str) -> String {
    format!("{}/__cl_bootstrap/{token}{path}", base.trim_end_matches('/'))
}

#[derive(Debug, Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Prereqs {
    pub node: Option<PathBuf>,
    pub docker: Option<PathBuf>,
    pub docker_running: bool,
    /// Problems that prevent the local server from starting at all.
    pub blocking: Vec<String>,
}

const EXTRA_PATH: &[&str] = &["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin", "/Applications/Docker.app/Contents/Resources/bin"];

fn home() -> PathBuf {
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/"))
}

/// PATH for child processes: GUI apps don't inherit the shell's PATH.
pub fn child_path(node: Option<&Path>) -> String {
    let mut parts: Vec<String> = vec![];
    if let Some(dir) = node.and_then(|n| n.parent()) {
        parts.push(dir.display().to_string());
    }
    parts.extend(EXTRA_PATH.iter().map(|s| s.to_string()));
    if let Ok(p) = std::env::var("PATH") {
        parts.push(p);
    }
    parts.join(":")
}

pub fn find_node() -> Option<PathBuf> {
    let mut c: Vec<PathBuf> = vec!["/opt/homebrew/bin/node".into(), "/usr/local/bin/node".into(), home().join(".volta/bin/node")];
    if let Ok(rd) = fs::read_dir(home().join(".nvm/versions/node")) {
        let mut vs: Vec<PathBuf> = rd.flatten().map(|e| e.path().join("bin/node")).collect();
        vs.sort();
        c.extend(vs.into_iter().rev());
    }
    if let Some(p) = c.into_iter().find(|p| p.is_file()) {
        return Some(p);
    }
    // last resort: ask a login shell
    let out = Command::new("/bin/zsh").args(["-lc", "command -v node"]).output().ok()?;
    let p = PathBuf::from(String::from_utf8_lossy(&out.stdout).trim());
    p.is_file().then_some(p)
}

pub fn find_docker() -> Option<PathBuf> {
    ["/usr/local/bin/docker", "/opt/homebrew/bin/docker", "/Applications/Docker.app/Contents/Resources/bin/docker"]
        .iter()
        .map(PathBuf::from)
        .find(|p| p.exists())
}

/// Cheap check without spawning the docker CLI: the Docker Desktop socket answers `/_ping`.
pub fn docker_socket_alive() -> bool {
    use std::os::unix::net::UnixStream;
    let socks = [home().join(".docker/run/docker.sock"), PathBuf::from("/var/run/docker.sock")];
    socks.iter().any(|s| {
        let Ok(mut c) = UnixStream::connect(s) else { return false };
        let _ = c.set_read_timeout(Some(Duration::from_secs(2)));
        if c.write_all(b"GET /_ping HTTP/1.0\r\nHost: docker\r\n\r\n").is_err() {
            return false;
        }
        let mut buf = [0u8; 64];
        matches!(c.read(&mut buf), Ok(n) if n > 12 && buf.starts_with(b"HTTP/1.") && &buf[9..12] == b"200")
    })
}

/// `docker info` answers within a few seconds when the daemon is up.
pub fn docker_running(docker: &Path) -> bool {
    let Ok(mut child) = Command::new(docker)
        .args(["info", "--format", "{{.ServerVersion}}"])
        .env("PATH", child_path(None))
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    else {
        return false;
    };
    let t = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(s)) => return s.success(),
            Ok(None) if t.elapsed() < Duration::from_secs(6) => std::thread::sleep(Duration::from_millis(100)),
            _ => {
                let _ = child.kill();
                return false;
            }
        }
    }
}

pub fn check_prereqs(repo: &Path, kit: Option<&Path>) -> Prereqs {
    if let Some(k) = kit {
        let mut p = Prereqs { docker: find_docker(), ..Default::default() };
        p.docker_running = p.docker.is_some() && docker_socket_alive();
        if let Err(e) = ServerKit::load(k) {
            p.blocking.push(format!("The app's built-in server is damaged ({e}). Reinstall Cloudleaf."));
        }
        return p;
    }
    let mut p = Prereqs { node: find_node(), docker: find_docker(), ..Default::default() };
    p.docker_running = p.docker.is_some() && docker_socket_alive();
    if p.node.is_none() {
        p.blocking.push("Node.js was not found (install it, e.g. `brew install node`).".into());
    }
    for (rel, what) in [
        ("worker/src/index.ts", "the Cloudleaf source"),
        ("node_modules/wrangler/bin/wrangler.js", "node_modules (run `npm install` in the repo)"),
        ("frontend/dist", "the built frontend (run frontend/scripts/locked-build.sh)"),
        ("desktop/local-server/gen-config.mjs", "desktop/local-server"),
        ("node_modules/miniflare/package.json", "node_modules (run `npm install` in the repo)"),
    ] {
        if !repo.join(rel).exists() {
            p.blocking.push(format!("Missing {what} in {}", repo.display()));
        }
    }
    p
}

/// `n` bytes from the OS CSPRNG, hex. Panics rather than return a predictable value (it makes secrets).
pub fn random_hex(n: usize) -> String {
    let mut buf = vec![0u8; n];
    fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut buf)).expect("reading /dev/urandom");
    hex::encode(buf)
}

/// Per-install secrets of the local server (0600 file in the app's data dir; never leave this Mac).
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Secrets {
    pub signing_key: String,
    pub github_token_key: String,
    pub backup_key_wrap: String,
    pub ai_proxy_secret: String,
}

/// `dir` = `<data_dir>/server`.
pub fn load_or_create_secrets(dir: &Path) -> std::io::Result<Secrets> {
    let path = dir.join("secrets.json");
    if let Some(s) = crate::state::load_json::<Secrets>(&path) {
        return Ok(s);
    }
    let s = Secrets { signing_key: random_hex(32), github_token_key: random_hex(32), backup_key_wrap: random_hex(32), ai_proxy_secret: random_hex(32) };
    crate::state::save_json(&path, &s)?;
    Ok(s)
}

pub fn port_open(port: u16) -> bool {
    TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], port)), Duration::from_millis(300)).is_ok()
}

pub struct LocalServer {
    child: Option<Child>,
    pgid: Option<i32>,
    pub url: String,
    pub containers: bool,
    pub log_path: PathBuf,
    pid_file: PathBuf,
    /// Shared secret the local Worker sends to the AI proxy.
    pub ai_secret: String,
    /// Per-launch secret the local server requires on every request.
    pub session_token: String,
}

fn kill_group(pgid: i32, sig: &str) {
    let _ = Command::new("/bin/kill").args([sig, &format!("-{pgid}")]).stdout(Stdio::null()).stderr(Stdio::null()).status();
}

impl LocalServer {
    /// Generate config, apply D1 migrations, prepare the workerd config, spawn workerd. Returns once the process started
    /// (call [`LocalServer::wait_ready`]).
    pub fn start(cfg: &ServerConfig, pre: &Prereqs) -> Result<LocalServer, String> {
        let canon = ServerConfig { repo: cfg.repo.canonicalize().unwrap_or_else(|_| cfg.repo.clone()), ..cfg.clone() };
        let cfg = &canon;
        if let Some(b) = pre.blocking.first() {
            return Err(b.clone());
        }
        let server_dir = cfg.data_dir.join("server");
        let state_dir = cfg.data_dir.join("state");
        let logs = cfg.data_dir.join("logs");
        for d in [&server_dir, &state_dir, &logs] {
            fs::create_dir_all(d).map_err(|e| format!("{}: {e}", d.display()))?;
        }
        let pid_file = server_dir.join("server.pgid");
        // a previous run that crashed may have left the server running
        if let Ok(s) = fs::read_to_string(&pid_file) {
            if let Ok(pgid) = s.trim().parse::<i32>() {
                kill_group(pgid, "-TERM");
                std::thread::sleep(Duration::from_millis(500));
            }
            let _ = fs::remove_file(&pid_file);
        }
        if port_open(cfg.port) {
            return Err(format!("Port {} is already in use by another program.", cfg.port));
        }
        let secrets = load_or_create_secrets(&server_dir).map_err(|e| e.to_string())?;
        if cfg.session_token.len() < 64 || !cfg.session_token.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("internal error: missing local session token".into());
        }
        let containers = false; // compiles never use wrangler's container support (see crate::compile)
        let log_path = logs.join("server.log");
        let log = || fs::OpenOptions::new().create(true).append(true).open(&log_path).map_err(|e| e.to_string());
        let mut l = log()?;
        let _ = writeln!(l, "\n==== {} starting local server on 127.0.0.1:{}{}", chrono::Local::now(), cfg.port, if cfg.kit.is_some() { " (server kit)" } else { "" });
        let (workerd, path_env) = match &cfg.kit {
            Some(k) => {
                let kit = ServerKit::load(k)?;
                kit.prepare(cfg, &secrets)?;
                (kit.workerd.clone(), child_path(None))
            }
            None => {
                let node = pre.node.clone().ok_or("Node.js was not found")?;
                prepare_checkout(cfg, &node, &secrets, &log_path)?;
                let wd: serde_json::Value = fs::read(server_dir.join("workerd.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).ok_or("workerd.json missing")?;
                (PathBuf::from(wd["bin"].as_str().ok_or("workerd binary unknown")?), child_path(Some(&node)))
            }
        };
        // 5. the long-running server: workerd alone on that config (no Node/wrangler/esbuild resident).
        //    The "loopback" service (Miniflare's Node side) is not needed by this Worker; it points at a
        //    closed port.
        let config_file = fs::File::open(server_dir.join("workerd.capnp")).map_err(|e| e.to_string())?;
        let child = Command::new(&workerd)
            .args(["serve", "--binary", "--experimental", &format!("--socket-addr=entry=127.0.0.1:{}", cfg.port), "--external-addr=loopback=127.0.0.1:9", "-"])
            .current_dir(&server_dir)
            .env("PATH", &path_env)
            .stdin(config_file)
            .stdout(log()?)
            .stderr(log()?)
            .process_group(0)
            .spawn()
            .map_err(|e| format!("starting the local server: {e}"))?;
        let pgid = child.id() as i32;
        let _ = fs::write(&pid_file, pgid.to_string());
        // Watchdog in the server's process group: when this (supervising) process goes away for any
        // reason — ⌘Q, a quit Apple Event that skips our exit hook, crash, force quit — the whole
        // wrangler/workerd group is terminated, so no orphaned server keeps the port.
        let _ = Command::new("/bin/sh")
            .arg("-c")
            .arg("while /bin/kill -0 \"$1\" 2>/dev/null; do /bin/sleep 1; done; /bin/kill -TERM -\"$2\" 2>/dev/null; /bin/sleep 6; /bin/kill -KILL -\"$2\" 2>/dev/null")
            .arg("cloudleaf-server-watchdog")
            .arg(std::process::id().to_string())
            .arg(pgid.to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .process_group(pgid)
            .spawn();
        Ok(LocalServer {
            child: Some(child),
            pgid: Some(pgid),
            url: format!("http://127.0.0.1:{}", cfg.port),
            containers,
            log_path,
            pid_file,
            ai_secret: secrets.ai_proxy_secret,
            session_token: cfg.session_token.clone(),
        })
    }

    pub fn wait_ready(&mut self, timeout: Duration) -> Result<(), String> {
        let client = local_client(&self.url, &self.session_token);
        let t = Instant::now();
        while t.elapsed() < timeout {
            if !self.is_running() {
                return Err(format!("the local server exited (see {})", self.log_path.display()));
            }
            if client.session().is_ok() {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(300));
        }
        Err(format!("the local server did not start within {}s (see {})", timeout.as_secs(), self.log_path.display()))
    }

    pub fn is_running(&mut self) -> bool {
        match self.child.as_mut() {
            Some(c) => matches!(c.try_wait(), Ok(None)),
            None => false,
        }
    }

    pub fn stop(&mut self) {
        if let Some(pgid) = self.pgid.take() {
            kill_group(pgid, "-TERM");
            let t = Instant::now();
            while t.elapsed() < Duration::from_secs(6) && self.is_running() {
                std::thread::sleep(Duration::from_millis(100));
            }
            if self.is_running() {
                kill_group(pgid, "-KILL");
            }
        }
        if let Some(mut c) = self.child.take() {
            let _ = c.wait();
        }
        let _ = fs::remove_file(&self.pid_file);
    }
}

impl Drop for LocalServer {
    fn drop(&mut self) {
        self.stop();
    }
}

/// Checkout mode: Node generates the config, applies D1 migrations and lets Miniflare assemble the workerd
/// config (`<data>/server/workerd.capnp` + `workerd.json` naming the binary).
fn prepare_checkout(cfg: &ServerConfig, node: &Path, secrets: &Secrets, log_path: &Path) -> Result<(), String> {
    let server_dir = cfg.data_dir.join("server");
    let state_dir = cfg.data_dir.join("state");
    let path_env = child_path(Some(node));
    let wrangler = cfg.repo.join("node_modules/wrangler/bin/wrangler.js");
    let config = server_dir.join("wrangler.json");
    let log = || fs::OpenOptions::new().create(true).append(true).open(log_path).map_err(|e| e.to_string());
    let local = cfg.repo.join("desktop/local-server");
    let run = |what: &str, args: Vec<std::ffi::OsString>| -> Result<(), String> {
        let st = Command::new(node)
            .args(&args)
            .current_dir(&server_dir)
            .env("PATH", &path_env)
            .env("CI", "1")
            .env("WRANGLER_SEND_METRICS", "false")
            // workerd's V8: favour memory over peak speed (production isolates are capped at 128 MB)
            .env("MINIFLARE_WORKERD_V8_FLAGS", "--optimize-for-size --max-semi-space-size=1 --max-old-space-size=192")
            .stdin(Stdio::null())
            .stdout(log()?)
            .stderr(log()?)
            .status()
            .map_err(|e| format!("{what}: {e}"))?;
        if st.success() { Ok(()) } else { Err(format!("{what} failed (see {})", log_path.display())) }
    };
    let os = |s: &str| std::ffi::OsString::from(s);
    // 1. wrangler config generated from the repo's wrangler.jsonc
    run("generating the server config", vec![local.join("gen-config.mjs").into(), cfg.repo.clone().into(), server_dir.clone().into(), os(&cfg.port.to_string()), os(&cfg.compile_port.to_string())])?;
    // 2. secrets + per-launch values (0600; read as vars by prepare.mjs like wrangler's .dev.vars)
    let dev_vars: String = server_vars(cfg, secrets).iter().filter(|(k, _)| !matches!(*k, "APP_ORIGIN" | "LOCAL_PORT" | "LOCAL_COMPILE_URL")).map(|(k, v)| format!("{k}={v}\n")).collect::<String>() + "ACCESS_AUD=\n";
    write_private(&server_dir.join(".dev.vars"), dev_vars.as_bytes()).map_err(|e| e.to_string())?;
    // 3. D1 migrations (same persistence layout as `wrangler dev --persist-to`)
    run("database migrations", vec![wrangler.into(), os("d1"), os("migrations"), os("apply"), os("cloudleaf"), os("--local"), os("--persist-to"), state_dir.clone().into(), os("-c"), config.into()])?;
    // 4. bundle (only when sources changed) + workerd config assembled by Miniflare, captured once
    run("preparing the local server", vec![local.join("prepare.mjs").into(), cfg.repo.clone().into(), server_dir.clone().into(), state_dir.into()])?;
    Ok(())
}

/// Per-install / per-launch values of the local Worker (vars + secrets).
fn server_vars(cfg: &ServerConfig, secrets: &Secrets) -> Vec<(&'static str, String)> {
    vec![
        ("SIGNING_KEY", secrets.signing_key.clone()),
        ("GITHUB_TOKEN_KEY", secrets.github_token_key.clone()),
        ("BACKUP_KEY_WRAP", secrets.backup_key_wrap.clone()),
        ("DEV_USER_EMAIL", cfg.owner_email.clone()),
        ("CLOUD_AI_PROXY", format!("http://127.0.0.1:{}", cfg.ai_proxy_port)),
        ("AI_PROXY_SECRET", secrets.ai_proxy_secret.clone()),
        ("LOCAL_COMPILE_TOKEN", cfg.compile_token.clone()),
        ("LOCAL_SESSION_TOKEN", cfg.session_token.clone()),
        ("APP_ORIGIN", format!("http://127.0.0.1:{}", cfg.port)),
        ("LOCAL_PORT", cfg.port.to_string()),
        ("LOCAL_COMPILE_URL", format!("http://127.0.0.1:{}", cfg.compile_port)),
    ]
}

// ---------------------------------------------------------------------------------------------
// Server kit (packaged app): prebuilt workerd config + assets + seed database, no Node at all.

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct KitMeta {
    format: u32,
    path_len: usize,
    var_len: usize,
    placeholders: KitPlaceholders,
    dirs: Vec<String>,
    d1: KitD1,
}
#[derive(Debug, Clone, serde::Deserialize)]
struct KitPlaceholders {
    data: String,
    kit: String,
    vars: std::collections::BTreeMap<String, String>,
}
#[derive(Debug, Clone, serde::Deserialize)]
struct KitD1 {
    file: String,
    seed: String,
    migrations: Vec<String>,
}

pub struct ServerKit {
    pub dir: PathBuf,
    pub workerd: PathBuf,
    meta: KitMeta,
}

impl ServerKit {
    /// The kit bundled with this executable: `<App>.app/Contents/Resources/server-kit` (+ `Contents/MacOS/workerd`).
    pub fn bundled() -> Option<PathBuf> {
        let exe = std::env::current_exe().ok()?.canonicalize().ok()?;
        let kit = exe.parent()?.parent()?.join("Resources/server-kit");
        kit.join("kit.json").is_file().then_some(kit)
    }

    pub fn load(dir: &Path) -> Result<ServerKit, String> {
        let dir = dir.canonicalize().map_err(|e| format!("{}: {e}", dir.display()))?;
        let meta: KitMeta = crate::state::load_json(&dir.join("kit.json")).ok_or("kit.json unreadable")?;
        if meta.format != 1 {
            return Err(format!("unsupported kit format {}", meta.format));
        }
        // packaged: Contents/MacOS/workerd next to the app binary; unpacked kit: <kit>/bin/workerd
        let beside = std::env::current_exe().ok().and_then(|e| e.canonicalize().ok()).and_then(|e| e.parent().map(|p| p.join("workerd")));
        let workerd = [dir.join("bin/workerd")].into_iter().chain(beside).find(|p| p.is_file()).ok_or("workerd binary missing")?;
        for f in ["workerd.capnp.tmpl", &meta.d1.seed] {
            if !dir.join(f).is_file() {
                return Err(format!("{f} missing"));
            }
        }
        Ok(ServerKit { dir, workerd, meta })
    }

    /// Writes `<data>/server/workerd.capnp` for this launch and brings the local database up to date.
    pub fn prepare(&self, cfg: &ServerConfig, secrets: &Secrets) -> Result<(), String> {
        let data = cfg.data_dir.canonicalize().map_err(|e| format!("{}: {e}", cfg.data_dir.display()))?;
        for d in &self.meta.dirs {
            let _ = fs::create_dir_all(data.join(d));
        }
        self.migrate(&data)?;
        let mut subs: Vec<(Vec<u8>, Vec<u8>)> = vec![
            (self.meta.placeholders.data.clone().into_bytes(), pad_path(&data, self.meta.path_len)?),
            (self.meta.placeholders.kit.clone().into_bytes(), pad_path(&self.dir, self.meta.path_len)?),
        ];
        for (k, v) in server_vars(cfg, secrets) {
            let ph = self.meta.placeholders.vars.get(k).ok_or_else(|| format!("kit has no placeholder for {k}"))?;
            if v.len() > self.meta.var_len || v.bytes().any(|b| b < 0x20) {
                return Err(format!("{k} is too long for the local server"));
            }
            subs.push((ph.clone().into_bytes(), format!("{v:<width$}", width = self.meta.var_len).into_bytes()));
        }
        let mut buf = fs::read(self.dir.join("workerd.capnp.tmpl")).map_err(|e| e.to_string())?;
        for (from, to) in &subs {
            if replace_all_same_len(&mut buf, from, to) == 0 {
                return Err("server kit template is incomplete".into());
            }
        }
        write_private(&cfg.data_dir.join("server/workerd.capnp"), &buf).map_err(|e| e.to_string())
    }

    /// First start: copy the migrated seed database. Later (app updates): apply new migrations with the
    /// system sqlite3, recording them in `d1_migrations` exactly like `wrangler d1 migrations apply`.
    fn migrate(&self, data: &Path) -> Result<(), String> {
        let db = data.join(&self.meta.d1.file);
        if !db.exists() {
            fs::create_dir_all(db.parent().unwrap()).map_err(|e| e.to_string())?;
            fs::copy(self.dir.join(&self.meta.d1.seed), &db).map_err(|e| format!("creating the local database: {e}"))?;
            return Ok(());
        }
        let out = Command::new("/usr/bin/sqlite3").arg(&db).arg("SELECT name FROM d1_migrations").output().map_err(|e| format!("sqlite3: {e}"))?;
        if !out.status.success() {
            return Err(format!("reading the local database: {}", String::from_utf8_lossy(&out.stderr).trim()));
        }
        let applied: std::collections::HashSet<String> = String::from_utf8_lossy(&out.stdout).lines().map(|l| l.trim().to_string()).collect();
        for name in self.meta.d1.migrations.iter().filter(|m| !applied.contains(*m)) {
            if !name.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c)) {
                return Err(format!("bad migration name {name}"));
            }
            let sql = fs::read_to_string(self.dir.join("migrations").join(name)).map_err(|e| format!("{name}: {e}"))?;
            let script = format!(".bail on\nBEGIN;\n{sql}\n;\nINSERT INTO d1_migrations (name) VALUES ('{name}');\nCOMMIT;\n");
            let mut child = Command::new("/usr/bin/sqlite3").arg(&db).stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::piped()).spawn().map_err(|e| format!("sqlite3: {e}"))?;
            child.stdin.take().unwrap().write_all(script.as_bytes()).map_err(|e| e.to_string())?;
            let o = child.wait_with_output().map_err(|e| e.to_string())?;
            if !o.status.success() {
                return Err(format!("database migration {name} failed: {}", String::from_utf8_lossy(&o.stderr).trim()));
            }
        }
        Ok(())
    }
}

/// `path` left-padded with '/' to exactly `len` bytes (`///Users/x` is the same path as `/Users/x`).
fn pad_path(path: &Path, len: usize) -> Result<Vec<u8>, String> {
    let s = path.to_str().ok_or("non-UTF-8 path")?;
    if s.len() > len || !s.starts_with('/') {
        return Err(format!("path too long for the local server: {s}"));
    }
    Ok(format!("{}{s}", "/".repeat(len - s.len())).into_bytes())
}

/// Replaces every occurrence of `from` with `to` (same length) in place; returns the count.
fn replace_all_same_len(buf: &mut [u8], from: &[u8], to: &[u8]) -> usize {
    assert_eq!(from.len(), to.len());
    let (n, first) = (from.len(), from[0]);
    let mut count = 0;
    let mut i = 0;
    while i + n <= buf.len() {
        if buf[i] == first && &buf[i..i + n] == from {
            buf[i..i + n].copy_from_slice(to);
            count += 1;
            i += n;
        } else {
            i += 1;
        }
    }
    count
}

fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    let mut f = fs::OpenOptions::new().create(true).write(true).truncate(true).mode(0o600).open(path)?;
    f.write_all(bytes)
}

// ---------------------------------------------------------------------------------------------
// AI proxy: 127.0.0.1:<ai_proxy_port>, only for the local Worker (shared secret). Adds the cloud login.

/// Serve forever on a background thread. Requests must carry `x-cloudleaf-proxy-secret` and target
/// `/api/cloudleaf/ai/*`; they are forwarded to `cloud_url` with the cloud cookie + CSRF token and the
/// response (incl. SSE streams) is streamed back.
pub fn spawn_ai_proxy(port: u16, secret: String, cloud_url: Arc<std::sync::Mutex<String>>, cookie: CookieSource, on_auth_failure: Arc<dyn Fn() + Send + Sync>) -> Result<(), String> {
    let server = tiny_http::Server::http(("127.0.0.1", port)).map_err(|e| format!("AI proxy on port {port}: {e}"))?;
    std::thread::Builder::new()
        .name("ai-proxy".into())
        .spawn(move || {
            let agent = ureq::AgentBuilder::new().redirects(0).timeout_connect(Duration::from_secs(8)).timeout(Duration::from_secs(300)).build();
            let clients: Arc<std::sync::Mutex<Option<(String, Arc<Client>)>>> = Arc::new(std::sync::Mutex::new(None));
            for req in server.incoming_requests() {
                let (agent, clients, secret, cloud_url, cookie, on_auth_failure) =
                    (agent.clone(), clients.clone(), secret.clone(), cloud_url.clone(), cookie.clone(), on_auth_failure.clone());
                // one thread per request: AI command/chat responses are long SSE streams
                std::thread::spawn(move || handle_ai(req, &agent, &clients, &secret, &cloud_url, &cookie, &*on_auth_failure));
            }
        })
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn handle_ai(
    mut req: tiny_http::Request, agent: &ureq::Agent, clients: &std::sync::Mutex<Option<(String, Arc<Client>)>>, secret: &str,
    cloud_url: &std::sync::Mutex<String>, cookie: &CookieSource, on_auth_failure: &(dyn Fn() + Send + Sync),
) {
    {
        {
                let json = |status: u16, msg: &str| {
                    tiny_http::Response::from_string(serde_json::json!({ "error": "ai_unavailable", "message": msg }).to_string())
                        .with_status_code(status)
                        .with_header("Content-Type: application/json".parse::<tiny_http::Header>().unwrap())
                };
                let ok_secret = req.headers().iter().any(|h| h.field.equiv("x-cloudleaf-proxy-secret") && h.value.as_str() == secret);
                let url = req.url().to_string();
                if !ok_secret || !url.starts_with("/api/cloudleaf/ai/") {
                    let _ = req.respond(json(403, "forbidden"));
                    return;
                }
                let base = cloud_url.lock().unwrap().clone();
                let c = {
                    let mut g = clients.lock().unwrap();
                    if g.as_ref().is_none_or(|(b, _)| *b != base) {
                        *g = Some((base.clone(), Arc::new(Client::new(&base, Some(cookie.clone())))));
                    }
                    g.as_ref().unwrap().1.clone()
                };
                let Some(cookie_val) = cookie() else {
                    let _ = req.respond(json(401, "Sign in to Cloudleaf (menu bar → Sign in) to use AI."));
                    return;
                };
                let method = req.method().as_str().to_string();
                let mut body = Vec::new();
                let _ = req.as_reader().read_to_end(&mut body);
                let ct = req.headers().iter().find(|h| h.field.equiv("content-type")).map(|h| h.value.as_str().to_string());
                let mut r = agent.request(&method, &format!("{base}{url}")).set("Cookie", &cookie_val).set("Accept", "application/json, text/event-stream");
                if method != "GET" {
                    match c.csrf_token(false) {
                        Ok(t) => r = r.set("X-Csrf-Token", &t),
                        Err(crate::types::SyncError::Auth) => {
                            on_auth_failure();
                            let _ = req.respond(json(401, "Your Cloudleaf sign-in expired — sign in again to use AI."));
                            return;
                        }
                        Err(_) => {
                            let _ = req.respond(json(503, "AI needs an internet connection."));
                            return;
                        }
                    }
                }
                if let Some(ct) = &ct {
                    r = r.set("Content-Type", ct);
                }
                let res = if method == "GET" { r.call() } else { r.send_bytes(&body) };
                let resp = match res {
                    Ok(x) => x,
                    Err(ureq::Error::Status(_, x)) => x,
                    Err(ureq::Error::Transport(_)) => {
                        let _ = req.respond(json(503, "AI needs an internet connection."));
                        return;
                    }
                };
                let status = resp.status();
                let rct = resp.content_type().to_string();
                if (300..400).contains(&status) || ((status == 401 || status == 403) && !rct.contains("json")) {
                    on_auth_failure();
                    let _ = req.respond(json(401, "Your Cloudleaf sign-in expired — sign in again to use AI."));
                    return;
                }
                let mut headers = vec![format!("Content-Type: {}", resp.header("content-type").unwrap_or("application/octet-stream")).parse::<tiny_http::Header>().unwrap()];
                for h in ["cache-control", "retry-after"] {
                    if let Some(v) = resp.header(h) {
                        if let Ok(hh) = format!("{h}: {v}").parse::<tiny_http::Header>() {
                            headers.push(hh);
                        }
                    }
                }
                let reader = resp.into_reader();
                let _ = req.respond(tiny_http::Response::new(tiny_http::StatusCode(status), headers, reader, None, None));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn same_length_substitution() {
        let mut b = b"xx@@A~~yy@@A~~".to_vec();
        assert_eq!(replace_all_same_len(&mut b, b"@@A~~", b"v    "), 2);
        assert_eq!(&b, b"xxv    yyv    ");
        assert_eq!(pad_path(Path::new("/Users/me"), 12).unwrap(), b"////Users/me");
        assert!(pad_path(Path::new("/Users/me"), 4).is_err());
        assert!(pad_path(Path::new("rel"), 10).is_err());
    }
}
