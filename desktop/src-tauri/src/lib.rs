//! Cloudleaf for macOS.
//!
//! * Runs a LOCAL Cloudleaf server (the Worker run by workerd, 127.0.0.1 only — from the bundled server
//!   kit, or from a source checkout in development) and shows its editor in the main window — works
//!   offline; compiles use the native TeX Live / Docker via the compile runner.
//! * Syncs every project with the user's own Cloudleaf deployment (URL chosen in the first-run wizard)
//!   through /api/cloudleaf/sync/*, using the login (Cloudflare Access or password session cookie)
//!   captured once from a sign-in window and kept in the Keychain.
//! * Mirrors projects as plain folders under a chosen root (e.g. inside Google Drive / OneDrive).
//! * Menu-bar status, settings window, launch at login.
mod keychain;

use cloudleaf_sync::api::{Client, CookieSource};
use cloudleaf_sync::compile::{self, EngineChoice, NativeTex, Runner, RunnerDeps};
use cloudleaf_sync::texlive::{TexLive, TlProgress, TlSource, TlStatus};
use cloudleaf_sync::orchestrator::{self, Command, Config, Status};
use cloudleaf_sync::server::{self, LocalServer, ServerConfig};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::menu::{AboutMetadata, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{TrayIcon, TrayIconBuilder};
use tauri::webview::{DownloadEvent, NewWindowResponse};
use tauri::{AppHandle, Manager, RunEvent, State, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

// ------------------------------------------------------------------------------------------ config

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AppConfig {
    pub sync: Config,
    /// Owner email of the cloud account; the local server logs in as this user (dev-login mode).
    pub owner_email: Option<String>,
    pub local_port: u16,
    pub ai_proxy_port: u16,
    /// Cloudleaf repo checkout the local server runs from (default: the checkout this app was built from).
    pub repo_path: Option<PathBuf>,
    pub launch_at_login: bool,
    /// Settings → Compiler (auto = native TeX Live 2025, else Docker; cloud only when chosen).
    pub compile_engine: EngineChoice,
    pub compile_port: u16,
    /// Compile image for the Docker engine (default: newest local build of compiler/Dockerfile).
    pub docker_image: Option<String>,
    /// First-run "Where should Cloudleaf keep your projects in sync?" answered.
    pub setup_done: bool,
}
impl Default for AppConfig {
    fn default() -> Self {
        AppConfig {
            sync: Config::default(),
            owner_email: None,
            local_port: 8797,
            ai_proxy_port: 8798,
            repo_path: None,
            launch_at_login: false,
            compile_engine: EngineChoice::Auto,
            compile_port: 8796,
            docker_image: None,
            setup_done: false,
        }
    }
}

fn default_repo() -> PathBuf {
    let p = PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../.."));
    p.canonicalize().unwrap_or(p)
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct ServerInfo {
    /// starting | running | stopped | error | needs-signin
    state: String,
    message: Option<String>,
    url: Option<String>,
    containers: bool,
    docker_installed: bool,
}

struct TrayItems {
    tray: TrayIcon,
    status: MenuItem<tauri::Wry>,
    server: MenuItem<tauri::Wry>,
    cloud: MenuItem<tauri::Wry>,
    folder: MenuItem<tauri::Wry>,
    pause: MenuItem<tauri::Wry>,
    signin: MenuItem<tauri::Wry>,
}

pub struct Shared {
    data_dir: PathBuf,
    cfg: Mutex<AppConfig>,
    status: Mutex<Status>,
    server: Mutex<ServerInfo>,
    local_server: Mutex<Option<LocalServer>>,
    tx: Mutex<Option<Sender<Command>>>,
    /// `CF_Authorization=…` for the cloud host, in memory (persisted only in the Keychain).
    cookie: Mutex<Option<String>>,
    cloud_url: Arc<Mutex<String>>,
    tray: Mutex<Option<TrayItems>>,
    notified: Mutex<std::collections::HashSet<String>>,
    signin_open: AtomicBool,
    bootstrapping: AtomicBool,
    runner: Mutex<Option<Arc<Runner>>>,
    /// Per-launch secret between the local Worker and the compile runner.
    compile_token: String,
    engine: Arc<Mutex<EngineChoice>>,
    docker_ok: Arc<AtomicBool>,
    docker_image_cache: Mutex<Option<String>>,
    tl_progress: Mutex<Option<TlProgress>>,
    tl_error: Mutex<Option<String>>,
    tl_installing: AtomicBool,
    /// Optional Microsoft core fonts (EULA accepted in Settings → Compiler).
    msfonts_installing: AtomicBool,
    msfonts_error: Mutex<Option<String>>,
    /// Files opened from Finder before the local server was ready.
    pending_opens: Mutex<Vec<PathBuf>>,
    /// Per-launch token of the start page server.
    ui_token: String,
    /// Per-launch secret the local server requires on every request (header/cookie; see
    /// desktop/local-server/entry.ts). The main webview gets it through [`Shared::editor_url`].
    local_token: String,
}

impl Shared {
    fn config_path(&self) -> PathBuf {
        self.data_dir.join("config.json")
    }
    fn save_config(&self) {
        let cfg = self.cfg.lock().unwrap().clone();
        let _ = cloudleaf_sync::state::save_json(&self.config_path(), &cfg);
    }
    fn send(&self, c: Command) {
        if let Some(tx) = self.tx.lock().unwrap().as_ref() {
            let _ = tx.send(c);
        }
    }
    fn local_url(&self) -> String {
        format!("http://127.0.0.1:{}", self.cfg.lock().unwrap().local_port)
    }
    /// Editor URL for the app's webview: passes through the one-time bootstrap that sets the session
    /// cookie, then lands on `path` (e.g. `/project`).
    fn editor_url(&self, path: &str) -> String {
        server::bootstrap_url(&self.local_url(), &self.local_token, path)
    }
    fn cloud_host(&self) -> String {
        Url::parse(&self.cloud_url.lock().unwrap()).ok().and_then(|u| u.host_str().map(String::from)).unwrap_or_default()
    }
    fn cloud_is_loopback(&self) -> bool {
        matches!(self.cloud_host().as_str(), "127.0.0.1" | "localhost")
    }
    /// Cookie header for the cloud, or None when not signed in / expired.
    fn cookie_header(&self) -> Option<String> {
        if self.cloud_is_loopback() {
            return Some(String::new()); // local stand-in server: dev login, no Access
        }
        let c = self.cookie.lock().unwrap().clone()?;
        if keychain::jwt_expired(&c) {
            return None;
        }
        Some(c)
    }
    fn load_cookie(&self) {
        *self.cookie.lock().unwrap() = keychain::get(&self.cloud_host());
    }
}

fn texlive(shared: &Shared) -> TexLive {
    TexLive::new(&shared.data_dir)
}

/// Newest local build of the compile image (compiler/Dockerfile): `cloudleaf-compiler:*` or the one
/// wrangler built (`cloudflare-dev/compilerdo:*`).
fn find_compile_image(docker: &Path) -> Option<String> {
    let out = std::process::Command::new(docker)
        .args(["images", "--format", "{{.CreatedAt}}|{{.Repository}}:{{.Tag}}"])
        .env("PATH", server::child_path(None))
        .output()
        .ok()?;
    let mut imgs: Vec<String> = String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter(|l| l.contains("|cloudleaf-compiler:") || l.contains("|cloudflare-dev/compilerdo:"))
        .map(String::from)
        .collect();
    imgs.sort();
    imgs.last().and_then(|l| l.split('|').nth(1)).map(String::from)
}

fn start_runner(shared: &Arc<Shared>) -> Result<Arc<Runner>, String> {
    let cfg = shared.cfg.lock().unwrap().clone();
    let s1 = shared.clone();
    let native = Arc::new(move || {
        let tl = texlive(&s1);
        matches!(tl.status(), TlStatus::Installed { .. }).then(|| NativeTex { latexmk: tl.latexmk(), env: tl.env() })
    });
    let s2 = shared.clone();
    let docker = Arc::new(move || {
        if !s2.docker_ok.load(Ordering::Relaxed) {
            return None;
        }
        let d = server::find_docker()?;
        let configured = s2.cfg.lock().unwrap().docker_image.clone();
        let img = match configured {
            Some(i) => i,
            None => {
                let mut cache = s2.docker_image_cache.lock().unwrap();
                if cache.is_none() {
                    *cache = find_compile_image(&d);
                }
                cache.clone()?
            }
        };
        Some((d, img))
    });
    let s3 = shared.clone();
    let cloud = Arc::new(move || {
        let c = s3.cfg.lock().unwrap().sync.clone();
        if !c.cloud_enabled() {
            return None;
        }
        s3.cookie_header()?;
        Some(Arc::new(Client::new(&c.cloud_url, Some(cookie_source(&s3)))))
    });
    let s4 = shared.clone();
    let flush = Arc::new(move |pid: &str| {
        let (tx, rx) = std::sync::mpsc::channel();
        s4.send(Command::FlushCloud { project: pid.to_string(), reply: tx });
        rx.recv_timeout(Duration::from_secs(180)).map_err(|_| "cloud sync did not finish in time".to_string())?
    });
    compile::spawn_runner(
        cfg.compile_port,
        RunnerDeps {
            data_dir: shared.data_dir.clone(),
            local_port: cfg.local_port,
            token: shared.compile_token.clone(),
            engine: shared.engine.clone(),
            native,
            docker,
            cloud,
            flush_cloud: flush,
            idle: Duration::from_secs(300),
        },
    )
}

fn cookie_source(shared: &Arc<Shared>) -> CookieSource {
    let s = shared.clone();
    Arc::new(move || s.cookie_header())
}

fn notify(title: &str, body: &str) {
    let esc = |s: &str| s.replace('\\', "\\\\").replace('"', "\\\"");
    let _ = std::process::Command::new("/usr/bin/osascript")
        .args(["-e", &format!("display notification \"{}\" with title \"{}\"", esc(body), esc(title))])
        .spawn();
}

fn open_path(p: &Path) {
    let _ = std::process::Command::new("/usr/bin/open").arg(p).spawn();
}
fn open_url(u: &str) {
    let _ = std::process::Command::new("/usr/bin/open").arg(u).spawn();
}

// ------------------------------------------------------------------------------------------ windows

fn is_local_editor_url(url: &Url, port: u16) -> bool {
    matches!(url.scheme(), "http") && matches!(url.host_str(), Some("127.0.0.1") | Some("localhost")) && (url.port() == Some(port) || url.port() == Some(ui_port(port)))
}

/// The start page is served from 127.0.0.1 (same *site* as the editor) so WebKit keeps ONE web-content
/// process for the main window instead of swapping processes when the editor loads.
fn ui_port(local_port: u16) -> u16 {
    local_port + 3
}

/// Injected into every window (also remote pages; it grants nothing): any IPC call that the ACL
/// denies is reported to the start-page server's log-only endpoint → <data>/logs/ui.log.
fn acl_probe_script(local_port: u16) -> String {
    format!(
        r#"(function(){{try{{var I=window.__TAURI_INTERNALS__;if(!I||I.__clProbe)return;var o=I.invoke;I.__clProbe=1;
I.invoke=function(c,a,x){{return o.call(I,c,a,x).catch(function(e){{var m=String(e&&e.message||e);if(/not allowed|denied|ACL/i.test(m)){{try{{navigator.sendBeacon('http://127.0.0.1:{port}/api/acl-report',location.origin+' '+c+': '+m)}}catch(_){{}}}}throw e}})}}}}catch(_){{}}}})();"#,
        port = ui_port(local_port)
    )
}

fn ui_url(shared: &Shared) -> String {
    let port = shared.cfg.lock().unwrap().local_port;
    format!("http://127.0.0.1:{}/?t={}", ui_port(port), shared.ui_token)
}

/// Tiny loopback server for the start page: GET / (page, needs ?t=token), GET /app.css|/loading.js|/icon.png,
/// GET /api/get_state and POST /api/<action> (header x-ui-token).
fn spawn_ui_server(app: &AppHandle, port: u16, token: String) -> Result<(), String> {
    let server = tiny_http::Server::http(("127.0.0.1", port)).map_err(|e| format!("start page on port {port}: {e}"))?;
    let app = app.clone();
    std::thread::spawn(move || {
        for mut req in server.incoming_requests() {
            let url = req.url().to_string();
            let path = url.split('?').next().unwrap_or("").to_string();
            let has = |h: &str| req.headers().iter().any(|x| x.field.as_str().as_str().eq_ignore_ascii_case("x-ui-token") && x.value.as_str() == h);
            let (status, ctype, body): (u16, &str, Vec<u8>) = match (req.method().as_str(), path.as_str()) {
                ("GET", "/") if url.contains(&format!("t={token}")) => (200, "text/html; charset=utf-8", include_str!("../../ui/loading.html").replace("<head>", &format!("<head><meta name=\"ui-token\" content=\"{token}\">")).into_bytes()),
                ("GET", "/app.css") => (200, "text/css", include_bytes!("../../ui/app.css").to_vec()),
                ("GET", "/loading.js") => (200, "text/javascript", include_bytes!("../../ui/loading.js").to_vec()),
                ("GET", "/icon.png") => (200, "image/png", include_bytes!("../../ui/icon.png").to_vec()),
                ("POST", "/api/acl-report") => {
                    let mut msg = vec![];
                    let _ = std::io::Read::read_to_end(&mut std::io::Read::take(req.as_reader(), 600), &mut msg);
                    ui_log(&app.state::<Arc<Shared>>(), &format!("ACL denied: {}", String::from_utf8_lossy(&msg)));
                    (204, "text/plain", vec![])
                }
                ("GET", "/api/get_state") if has(&token) => {
                    let shared = app.state::<Arc<Shared>>();
                    let mut srv = shared.server.lock().unwrap().clone();
                    // the start page navigates to `url + '/project'`: route it through the cookie bootstrap
                    if srv.url.is_some() {
                        srv.url = Some(shared.editor_url(""));
                    }
                    (200, "application/json", serde_json::to_vec(&json!({ "server": srv })).unwrap())
                }
                ("POST", a) if has(&token) && a.starts_with("/api/") => {
                    let mut sink = vec![];
                    let _ = std::io::Read::read_to_end(req.as_reader(), &mut sink);
                    match &a[5..] {
                        "sign_in" => open_signin(&app),
                        "restart_local_server" => restart_server(&app),
                        "show_log" => open_path(&app.state::<Arc<Shared>>().data_dir.join("logs/server.log")),
                        "report" => ui_log(&app.state::<Arc<Shared>>(), &String::from_utf8_lossy(&sink)),
                        "settings" => {
                            let a2 = app.clone();
                            let _ = app.run_on_main_thread(move || show_settings(&a2));
                        }
                        _ => {}
                    }
                    (204, "text/plain", vec![])
                }
                _ => (404, "text/plain", b"not found".to_vec()),
            };
            let mut resp = tiny_http::Response::from_data(body).with_status_code(status);
            if let Ok(h) = tiny_http::Header::from_bytes("Content-Type", ctype) {
                resp.add_header(h);
            }
            if let Ok(h) = tiny_http::Header::from_bytes("Cache-Control", "no-store") {
                resp.add_header(h);
            }
            let _ = req.respond(resp);
        }
    });
    Ok(())
}

fn main_window(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    if let Some(w) = app.get_webview_window("main") {
        return Ok(w);
    }
    let port = app.state::<Arc<Shared>>().cfg.lock().unwrap().local_port;
    let downloads = dirs::download_dir().unwrap_or_else(|| PathBuf::from("/tmp"));
    // downloads in progress: (url, destination), to quarantine the file when it finishes
    let in_flight: Arc<Mutex<Vec<(String, PathBuf)>>> = Arc::default();
    let start = app.state::<Arc<Shared>>().inner().clone();
    let start_url = Url::parse(&ui_url(&start)).map_err(|e| tauri::Error::AssetNotFound(e.to_string()))?;
    WebviewWindowBuilder::new(app, "main", WebviewUrl::External(start_url))
        .initialization_script(acl_probe_script(port))
        .title("Cloudleaf")
        .inner_size(1360.0, 900.0)
        .min_inner_size(760.0, 520.0)
        .on_navigation(move |url| {
            // the editor (local server) and our bundled pages stay in the window; anything else → browser
            if url.scheme() == "tauri" || url.scheme() == "about" || url.scheme() == "blob" || url.scheme() == "data" || is_local_editor_url(url, port) {
                return true;
            }
            if matches!(url.scheme(), "http" | "https" | "mailto") {
                open_url(url.as_str());
            }
            false
        })
        .on_new_window(move |url, _features| {
            if is_local_editor_url(&url, port) || url.scheme() == "blob" {
                NewWindowResponse::Allow // e.g. "open PDF in new tab"
            } else {
                open_url(url.as_str());
                NewWindowResponse::Deny
            }
        })
        .on_download(move |_wv, event| {
            match event {
                DownloadEvent::Requested { url, destination } => {
                    // PDFs / zips from the editor go to ~/Downloads
                    let name = destination
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .filter(|n| !n.is_empty())
                        .or_else(|| url.path_segments().and_then(|mut s| s.next_back().map(String::from)))
                        .unwrap_or_else(|| "download".into());
                    *destination = downloads.join(name);
                    in_flight.lock().unwrap().push((url.to_string(), destination.clone()));
                }
                DownloadEvent::Finished { url, path, .. } => {
                    // WebKit does not quarantine what an app's download delegate saves: mark it so
                    // Gatekeeper checks e.g. a .command/.app from a shared project before it runs.
                    // (On macOS `path` is always None; the destination is remembered from Requested.)
                    let mut q = in_flight.lock().unwrap();
                    let key = url.to_string();
                    let dest = q.iter().position(|(u, _)| *u == key).map(|i| q.remove(i).1);
                    drop(q);
                    if let Some(p) = path.or(dest) {
                        cloudleaf_sync::disk::quarantine(&p);
                    }
                }
                _ => {}
            }
            true
        })
        .build()
}

fn show_main(app: &AppHandle) {
    if let Ok(w) = main_window(app) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

fn show_settings(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("settings") {
        let _ = w.show();
        let _ = w.set_focus();
        return;
    }
    let lp = app.state::<Arc<Shared>>().cfg.lock().unwrap().local_port;
    let _ = WebviewWindowBuilder::new(app, "settings", WebviewUrl::App("settings.html".into()))
        .initialization_script(acl_probe_script(lp))
        .title("Cloudleaf Settings")
        .inner_size(760.0, 720.0)
        .min_inner_size(560.0, 480.0)
        .build();
}

/// Cloud sign-in: a normal webview on the cloud URL (Cloudflare Access login). When the Access cookie
/// appears and works, it goes to the Keychain and the window closes.
fn open_signin(app: &AppHandle) {
    let shared = app.state::<Arc<Shared>>().inner().clone();
    if let Some(w) = app.get_webview_window("signin") {
        let _ = w.show();
        let _ = w.set_focus();
        return;
    }
    let cloud = shared.cloud_url.lock().unwrap().clone();
    let Ok(url) = Url::parse(&cloud) else { return };
    let lp = shared.cfg.lock().unwrap().local_port;
    let _win = match WebviewWindowBuilder::new(app, "signin", WebviewUrl::External(url.clone()))
        .initialization_script(acl_probe_script(lp))
        .title("Sign in to Cloudleaf")
        .inner_size(520.0, 720.0)
        .on_navigation(|_| true)
        .build()
    {
        Ok(w) => w,
        Err(_) => return,
    };
    shared.signin_open.store(true, Ordering::SeqCst);
    let app2 = app.clone();
    std::thread::spawn(move || {
        // Generic capture: whatever cookies the cloud host set during sign-in (Cloudflare Access
        // `CF_Authorization`, or the server's own session cookie in password-login mode) are tried
        // against /api/cloudleaf/sync/session; the server may name the ones that matter (`authCookies`).
        let mut last_tried = String::new();
        for _ in 0..1200 {
            std::thread::sleep(Duration::from_millis(1000));
            let Some(w) = app2.get_webview_window("signin") else { break };
            let candidate = if shared.cloud_is_loopback() {
                Some(String::new())
            } else {
                let pairs: Vec<(String, String)> = w.cookies_for_url(url.clone()).ok().unwrap_or_default().into_iter().map(|c| (c.name().to_string(), c.value().to_string())).collect();
                let header = keychain::cookie_header(&pairs, None);
                (!header.is_empty() && header != last_tried).then(|| {
                    last_tried = header.clone();
                    header
                })
            };
            let Some(mut cookie) = candidate else { continue };
            let src: CookieSource = { let c = cookie.clone(); Arc::new(move || Some(c.clone())) };
            let client = Client::new(&cloud, Some(src));
            let Ok(session) = client.session() else { continue };
            if let (Some(names), false) = (&session.auth_cookies, cookie.is_empty()) {
                let pairs: Vec<(String, String)> = cookie.split("; ").filter_map(|kv| kv.split_once('=').map(|(n, v)| (n.to_string(), v.to_string()))).collect();
                let kept = keychain::cookie_header(&pairs, Some(names));
                if !kept.is_empty() {
                    cookie = kept;
                }
            }
            if !cookie.is_empty() {
                if let Err(e) = keychain::set(&shared.cloud_host(), &cookie) {
                    eprintln!("cloudleaf: keychain write failed: {e}");
                }
            }
            *shared.cookie.lock().unwrap() = Some(cookie);
            shared.notified.lock().unwrap().remove("signin");
            {
                let mut cfg = shared.cfg.lock().unwrap();
                if cfg.owner_email.is_none() {
                    cfg.owner_email = Some(session.user.email.clone());
                }
            }
            shared.save_config();
            shared.send(Command::CloudAuthChanged);
            let _ = w.close();
            bootstrap(app2.clone());
            break;
        }
        shared.signin_open.store(false, Ordering::SeqCst);
    });
}

// ------------------------------------------------------------------------------------------ server + sync

fn set_server(app: &AppHandle, f: impl FnOnce(&mut ServerInfo)) {
    let shared = app.state::<Arc<Shared>>();
    f(&mut shared.server.lock().unwrap());
    refresh_tray(app);
}

/// Start (or continue) the local server and the sync thread. Safe to call repeatedly.
fn bootstrap(app: AppHandle) {
    let shared = app.state::<Arc<Shared>>().inner().clone();
    if shared.bootstrapping.swap(true, Ordering::SeqCst) {
        return;
    }
    std::thread::spawn(move || {
        let done = || shared.bootstrapping.store(false, Ordering::SeqCst);
        // 1. who is the owner? (the local server logs in as the same email as the cloud account;
        //    purely local use gets a local identity)
        let (setup_done, cloud_on, has_owner) = {
            let c = shared.cfg.lock().unwrap();
            (c.setup_done, c.sync.cloud_enabled(), c.owner_email.is_some())
        };
        if !has_owner && !setup_done {
            set_server(&app, |s| {
                s.state = "needs-setup".into();
                s.message = Some("Choose where Cloudleaf keeps your projects in sync (Settings).".into());
            });
            done();
            return;
        }
        if !has_owner && !cloud_on {
            shared.cfg.lock().unwrap().owner_email = Some("me@cloudleaf.local".into());
            shared.save_config();
        }
        if shared.cfg.lock().unwrap().owner_email.is_none() {
            let cloud = shared.cloud_url.lock().unwrap().clone();
            match Client::new(&cloud, Some(cookie_source(&shared))).session() {
                Ok(s) => {
                    shared.cfg.lock().unwrap().owner_email = Some(s.user.email);
                    shared.save_config();
                }
                Err(e) => {
                    let offline = matches!(e, cloudleaf_sync::SyncError::Offline(_));
                    set_server(&app, |s| {
                        s.state = "needs-signin".into();
                        s.message = Some(if offline {
                            "First start: connect to the internet and sign in to Cloudleaf (or enter your email in Settings).".into()
                        } else {
                            "Sign in to Cloudleaf once so this Mac can sync with the cloud.".into()
                        });
                    });
                    if !offline {
                        let a = app.clone();
                        let _ = app.run_on_main_thread(move || open_signin(&a));
                    }
                    done();
                    return;
                }
            }
        }
        // 2. local server
        let running = shared.local_server.lock().unwrap().as_mut().is_some_and(|s| s.is_running());
        if !running {
            start_server(&app, &shared);
        }
        // 3. sync thread (once)
        if shared.tx.lock().unwrap().is_none() {
            start_sync(&app, &shared);
        }
        done();
    });
}

fn start_server(app: &AppHandle, shared: &Arc<Shared>) {
    let cfg = shared.cfg.lock().unwrap().clone();
    let repo = cfg.repo_path.clone().unwrap_or_else(default_repo);
    set_server(app, |s| {
        s.state = "starting".into();
        s.message = Some("Starting the local Cloudleaf server…".into());
    });
    // packaged app: the bundled server kit, unless a source checkout was chosen in Settings
    let kit = if cfg.repo_path.is_none() { test_hook("CLOUDLEAF_SERVER_KIT").map(PathBuf::from).or_else(server::ServerKit::bundled) } else { None };
    let pre = server::check_prereqs(&repo, kit.as_deref());
    let scfg = ServerConfig {
        repo,
        kit,
        data_dir: shared.data_dir.clone(),
        port: cfg.local_port,
        ai_proxy_port: cfg.ai_proxy_port,
        compile_port: cfg.compile_port,
        compile_token: shared.compile_token.clone(),
        session_token: shared.local_token.clone(),
        owner_email: cfg.owner_email.clone().unwrap_or_default(),
    };
    let started = LocalServer::start(&scfg, &pre).and_then(|mut s| s.wait_ready(Duration::from_secs(120)).map(|_| s));
    match started {
        Ok(s) => {
            let url = s.url.clone();
            let entry = shared.editor_url("/project");
            let containers = s.containers;
            *shared.local_server.lock().unwrap() = Some(s);
            set_server(app, |i| {
                i.state = "running".into();
                i.url = Some(url.clone());
                i.containers = containers;
                i.docker_installed = pre.docker.is_some();
                let _ = containers;
                i.message = None;
            });
            let a = app.clone();
            let _ = app.run_on_main_thread(move || {
                if let Some(w) = a.get_webview_window("main") {
                    if let Ok(u) = Url::parse(&entry) {
                        let _ = w.navigate(u);
                    }
                }
            });
            process_opens(app.clone());
        }
        Err(e) => set_server(app, |i| {
            i.state = "error".into();
            i.message = Some(e);
        }),
    }
}

fn start_sync(app: &AppHandle, shared: &Arc<Shared>) {
    let (tx, rx) = std::sync::mpsc::channel();
    *shared.tx.lock().unwrap() = Some(tx.clone());
    let cfg = shared.cfg.lock().unwrap().sync.clone();
    let orch = orchestrator::Orchestrator::new(cfg, &shared.local_url(), Some(server::local_auth(&shared.local_token)), Some(cookie_source(shared)), shared.data_dir.join("sync"));
    let app2 = app.clone();
    let shared2 = shared.clone();
    std::thread::Builder::new()
        .name("sync".into())
        .spawn(move || {
            orchestrator::run(orch, rx, tx, move |st| {
                let prev = std::mem::replace(&mut *shared2.status.lock().unwrap(), st.clone());
                notify_changes(&shared2, &prev, st);
                refresh_tray(&app2);
            })
        })
        .ok();
}

fn notify_changes(shared: &Shared, prev: &Status, st: &Status) {
    let mut seen = shared.notified.lock().unwrap();
    if st.cloud.state == "signin" && seen.insert("signin".into()) {
        notify("Cloudleaf", "Sign in again to keep syncing with the cloud. Local editing continues.");
    }
    if st.conflicts.len() > prev.conflicts.len() {
        if let Some(c) = st.conflicts.last() {
            notify("Cloudleaf: edit conflict", &format!("{} — {}: your version was kept as “{}”.", c.project, c.path, c.copy));
        }
    }
    for p in &st.projects {
        for pend in &p.pending {
            if seen.insert(format!("pending:{}:{}", p.id, pend.count)) {
                notify("Cloudleaf paused deletions", &format!("{}: {} files would be deleted ({}). Review in Settings.", p.name, pend.count, pend.target));
            }
        }
    }
}

fn hm(ms: Option<i64>) -> String {
    ms.and_then(|m| chrono::DateTime::from_timestamp_millis(m))
        .map(|t| t.with_timezone(&chrono::Local).format("%H:%M").to_string())
        .unwrap_or_else(|| "—".into())
}

fn refresh_tray(app: &AppHandle) {
    let shared = app.state::<Arc<Shared>>();
    let st = shared.status.lock().unwrap().clone();
    let srv = shared.server.lock().unwrap().clone();
    let paused = shared.cfg.lock().unwrap().sync.paused;
    let guard = shared.tray.lock().unwrap();
    let Some(t) = guard.as_ref() else { return };
    let summary = if srv.state != "running" && srv.state != "" { if srv.state == "starting" { "starting" } else { "error" } } else { st.summary() };
    let headline = match summary {
        "idle" => format!("Cloudleaf — up to date ({})", hm(st.cloud.last_sync.or(st.mirror.last_sync))),
        "syncing" => "Cloudleaf — syncing…".into(),
        "conflicts" => format!("Cloudleaf — {} conflict cop{} kept", st.conflicts.len(), if st.conflicts.len() == 1 { "y" } else { "ies" }),
        "signin" => "Cloudleaf — sign-in needed".into(),
        "offline" => "Cloudleaf — offline (changes are queued)".into(),
        "paused" => "Cloudleaf — sync paused".into(),
        "attention" => "Cloudleaf — deletions waiting for approval".into(),
        "starting" => "Cloudleaf — starting local server…".into(),
        _ => "Cloudleaf — needs attention".into(),
    };
    let server_line = match srv.state.as_str() {
        "running" => format!("Local server: running{}", if srv.containers { "" } else { " (compiling off — start Docker)" }),
        "starting" => "Local server: starting…".into(),
        "needs-signin" => "Local server: waiting for first sign-in".into(),
        "" => "Local server: —".into(),
        _ => format!("Local server: {}", srv.message.clone().unwrap_or_else(|| srv.state.clone())),
    };
    let pair = |p: &orchestrator::PairStatus| match p.state.as_str() {
        "synced" => format!("synced {}", hm(p.last_sync)),
        "" => "—".into(),
        "signin" => "sign-in needed".into(),
        "waiting" => "waiting for local server".into(),
        s => p.message.clone().filter(|m| s == "error" || s == "off" && !m.is_empty()).unwrap_or_else(|| s.to_string()),
    };
    let _ = t.status.set_text(&headline);
    let _ = t.server.set_text(&server_line);
    let _ = t.cloud.set_text(format!("Cloud: {}", pair(&st.cloud)));
    let _ = t.folder.set_text(format!("Folders: {}", pair(&st.mirror)));
    let _ = t.pause.set_text(if paused { "Resume Sync" } else { "Pause Sync" });
    let _ = t.signin.set_text(if st.cloud.state == "signin" || srv.state == "needs-signin" { "Sign In to Cloudleaf…" } else { "Sign In Again…" });
    let mark = match summary {
        "syncing" | "starting" => Some("⇅"),
        "error" | "signin" | "attention" => Some("!"),
        "paused" => Some("‖"),
        _ => None,
    };
    let _ = t.tray.set_title(mark);
    let _ = t.tray.set_tooltip(Some(&headline));
}

fn stop_everything(app: &AppHandle) {
    let shared = app.state::<Arc<Shared>>().inner().clone();
    shared.send(Command::Shutdown);
    let server = shared.local_server.lock().unwrap().take();
    if let Some(mut s) = server {
        s.stop();
    }
    let runner = shared.runner.lock().unwrap().clone();
    if let Some(r) = runner {
        r.stop_docker();
    }
}

// ------------------------------------------------------------------------------------------ menus

fn build_app_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let about = AboutMetadata {
        name: Some("Cloudleaf".into()),
        version: Some(env!("CARGO_PKG_VERSION").into()),
        comments: Some("Local Cloudleaf server, cloud sync and folder sync.".into()),
        license: Some("AGPL-3.0".into()),
        ..Default::default()
    };
    let app_menu = Submenu::with_items(app, "Cloudleaf", true, &[
        &PredefinedMenuItem::about(app, Some("About Cloudleaf"), Some(about))?,
        &MenuItem::with_id(app, "check_updates", "Check for Updates…", true, None::<&str>)?,
        &PredefinedMenuItem::separator(app)?,
        &MenuItem::with_id(app, "settings", "Settings…", true, Some("CmdOrCtrl+,"))?,
        &PredefinedMenuItem::separator(app)?,
        &PredefinedMenuItem::services(app, None)?,
        &PredefinedMenuItem::separator(app)?,
        &PredefinedMenuItem::hide(app, None)?,
        &PredefinedMenuItem::hide_others(app, None)?,
        &PredefinedMenuItem::show_all(app, None)?,
        &PredefinedMenuItem::separator(app)?,
        &MenuItem::with_id(app, "quit", "Quit Cloudleaf", true, Some("CmdOrCtrl+Q"))?, // custom: stops the local server first
    ])?;
    let file = Submenu::with_items(app, "File", true, &[
        &MenuItem::with_id(app, "projects", "All Projects", true, Some("CmdOrCtrl+Shift+P"))?,
        &MenuItem::with_id(app, "open_folder", "Open Sync Folder", true, Some("CmdOrCtrl+Shift+O"))?,
        &MenuItem::with_id(app, "sync_now", "Sync Now", true, Some("CmdOrCtrl+Alt+S"))?,
        &PredefinedMenuItem::separator(app)?,
        &PredefinedMenuItem::close_window(app, None)?,
    ])?;
    let edit = Submenu::with_items(app, "Edit", true, &[
        &PredefinedMenuItem::undo(app, None)?,
        &PredefinedMenuItem::redo(app, None)?,
        &PredefinedMenuItem::separator(app)?,
        &PredefinedMenuItem::cut(app, None)?,
        &PredefinedMenuItem::copy(app, None)?,
        &PredefinedMenuItem::paste(app, None)?,
        &PredefinedMenuItem::select_all(app, None)?,
    ])?;
    let view = Submenu::with_items(app, "View", true, &[
        &MenuItem::with_id(app, "reload", "Reload", true, Some("CmdOrCtrl+R"))?,
        &MenuItem::with_id(app, "back", "Back", true, Some("CmdOrCtrl+["))?,
        &MenuItem::with_id(app, "forward", "Forward", true, Some("CmdOrCtrl+]"))?,
        &PredefinedMenuItem::separator(app)?,
        &PredefinedMenuItem::fullscreen(app, None)?,
    ])?;
    let window = Submenu::with_items(app, "Window", true, &[
        &PredefinedMenuItem::minimize(app, None)?,
        &PredefinedMenuItem::maximize(app, Some("Zoom"))?,
        &PredefinedMenuItem::separator(app)?,
        &MenuItem::with_id(app, "show_main", "Cloudleaf", true, Some("CmdOrCtrl+0"))?,
    ])?;
    let help = Submenu::with_items(app, "Help", true, &[
        &MenuItem::with_id(app, "help", "Cloudleaf Desktop Help", true, None::<&str>)?,
        &MenuItem::with_id(app, "check_updates", "Check for Updates…", true, None::<&str>)?,
        &MenuItem::with_id(app, "server_log", "Show Local Server Log", true, None::<&str>)?,
        &MenuItem::with_id(app, "restart_server", "Restart Local Server", true, None::<&str>)?,
    ])?;
    Menu::with_items(app, &[&app_menu, &file, &edit, &view, &window, &help])
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let status = MenuItem::with_id(app, "t_status", "Cloudleaf — starting…", false, None::<&str>)?;
    let server = MenuItem::with_id(app, "t_server", "Local server: —", false, None::<&str>)?;
    let cloud = MenuItem::with_id(app, "t_cloud", "Cloud: —", false, None::<&str>)?;
    let folder = MenuItem::with_id(app, "t_folder", "Folders: —", false, None::<&str>)?;
    let pause = MenuItem::with_id(app, "pause", "Pause Sync", true, None::<&str>)?;
    let signin = MenuItem::with_id(app, "signin", "Sign In to Cloudleaf…", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[
        &status, &server, &cloud, &folder,
        &PredefinedMenuItem::separator(app)?,
        &MenuItem::with_id(app, "show_main", "Open Cloudleaf", true, None::<&str>)?,
        &MenuItem::with_id(app, "open_folder", "Open Sync Folder", true, None::<&str>)?,
        &MenuItem::with_id(app, "sync_now", "Sync Now", true, None::<&str>)?,
        &pause,
        &signin,
        &MenuItem::with_id(app, "settings", "Settings…", true, None::<&str>)?,
        &PredefinedMenuItem::separator(app)?,
        &MenuItem::with_id(app, "quit", "Quit Cloudleaf", true, None::<&str>)?,
    ])?;
    let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/tray-template.png"))?;
    let tray = TrayIconBuilder::with_id("cloudleaf").icon(icon).icon_as_template(true).menu(&menu).show_menu_on_left_click(true).tooltip("Cloudleaf").build(app)?;
    *app.state::<Arc<Shared>>().tray.lock().unwrap() = Some(TrayItems { tray, status, server, cloud, folder, pause, signin });
    Ok(())
}

fn eval_main(app: &AppHandle, js: &str) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.eval(js);
    }
}

fn on_menu(app: &AppHandle, id: &str) {
    let shared = app.state::<Arc<Shared>>().inner().clone();
    match id {
        "settings" => show_settings(app),
        "show_main" => show_main(app),
        "projects" => {
            show_main(app);
            eval_main(app, "location.pathname.startsWith('/project') && location.href !== location.origin + '/project' && (location.href = '/project')");
        }
        "open_folder" => {
            if let Some(root) = shared.cfg.lock().unwrap().sync.mirror_root.clone() {
                open_path(&root);
            } else {
                show_settings(app);
            }
        }
        "sync_now" => shared.send(Command::SyncNow),
        "pause" => {
            let cfg = {
                let mut c = shared.cfg.lock().unwrap();
                c.sync.paused = !c.sync.paused;
                c.sync.clone()
            };
            shared.save_config();
            shared.send(Command::Config(cfg));
            refresh_tray(app);
        }
        "signin" => open_signin(app),
        "reload" => eval_main(app, "location.reload()"),
        "back" => eval_main(app, "history.back()"),
        "forward" => eval_main(app, "history.forward()"),
        "help" => {
            let local = default_repo().join("docs/DESKTOP.md");
            if server::ServerKit::bundled().is_none() && local.is_file() {
                open_path(&local);
            } else {
                open_url(&format!("{}/blob/main/docs/DESKTOP.md", env!("CARGO_PKG_REPOSITORY")));
            }
        }
        "check_updates" => check_for_updates(app.clone(), true),
        "server_log" => open_path(&shared.data_dir.join("logs/server.log")),
        "restart_server" => restart_server(app),
        "quit" => {
            stop_everything(app);
            app.exit(0);
        }
        _ => {}
    }
}

fn restart_server(app: &AppHandle) {
    let shared = app.state::<Arc<Shared>>().inner().clone();
    let app2 = app.clone();
    std::thread::spawn(move || {
        if let Some(mut s) = shared.local_server.lock().unwrap().take() {
            s.stop();
        }
        let a = app2.clone();
        let _ = app2.run_on_main_thread(move || {
            if let Some(w) = a.get_webview_window("main") {
                if let Ok(u) = Url::parse(&ui_url(&a.state::<Arc<Shared>>())) {
                    let _ = w.navigate(u);
                }
            }
        });
        bootstrap(app2);
    });
}

// ------------------------------------------------------------------------------------------ updates

/// Tauri updater: `latest.json` on GitHub Releases (tauri.conf.json → plugins.updater), archives signed
/// with the updater key (minisign) on top of Apple code signing + notarization. Checked once at launch
/// (release builds, silent unless an update exists) and from the menu (`interactive`: also reports
/// "up to date" and errors).
fn check_for_updates(app: AppHandle, interactive: bool) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    use tauri_plugin_updater::UpdaterExt;
    std::thread::spawn(move || {
        let say = |title: &str, msg: &str, kind: MessageDialogKind| {
            app.dialog().message(msg).title(title).kind(kind).blocking_show();
        };
        let result = tauri::async_runtime::block_on(async { app.updater().map_err(|e| e.to_string())?.check().await.map_err(|e| e.to_string()) });
        let update = match result {
            Ok(Some(u)) => u,
            Ok(None) => {
                if interactive {
                    say("Cloudleaf", &format!("Cloudleaf {} is the latest version.", env!("CARGO_PKG_VERSION")), MessageDialogKind::Info);
                }
                return;
            }
            Err(e) => {
                if interactive {
                    say("Cloudleaf", &format!("Couldn't check for updates: {e}"), MessageDialogKind::Warning);
                }
                return;
            }
        };
        let notes = update.body.clone().filter(|b| !b.trim().is_empty()).map(|b| format!("\n\n{}", b.chars().take(600).collect::<String>())).unwrap_or_default();
        let yes = app
            .dialog()
            .message(format!("Cloudleaf {} is available (you have {}).{notes}", update.version, update.current_version))
            .title("Update Cloudleaf")
            .buttons(MessageDialogButtons::OkCancelCustom("Install and Restart".into(), "Later".into()))
            .blocking_show();
        if !yes {
            return;
        }
        let installed = tauri::async_runtime::block_on(update.download_and_install(|_, _| {}, || {}));
        match installed {
            Ok(()) => app.restart(), // RunEvent::Exit stops the local server and the runner first
            Err(e) => say("Cloudleaf", &format!("The update could not be installed: {e}"), MessageDialogKind::Error),
        }
    });
}

// ------------------------------------------------------------------------------------------ open files from Finder

const TEX_EXT: &[&str] = &["tex", "bib", "cls", "sty", "ltx", "bbx", "cbx", "dtx", "ins", "bst"];

fn local_client(shared: &Shared) -> Client {
    server::local_client(&shared.local_url(), &shared.local_token)
}

/// Finder "Open With → Cloudleaf" (cold start or while running). Queued until the local server runs.
fn open_files(app: &AppHandle, paths: Vec<PathBuf>) {
    let shared = app.state::<Arc<Shared>>().inner().clone();
    shared.pending_opens.lock().unwrap().extend(paths);
    process_opens(app.clone());
}

fn process_opens(app: AppHandle) {
    let shared = app.state::<Arc<Shared>>().inner().clone();
    if shared.server.lock().unwrap().state != "running" {
        return; // start_server calls us again when ready
    }
    let paths: Vec<PathBuf> = std::mem::take(&mut *shared.pending_opens.lock().unwrap());
    if paths.is_empty() {
        return;
    }
    std::thread::spawn(move || {
        for p in paths {
            if let Err(e) = open_one(&app, &shared, &p) {
                notify("Cloudleaf", &format!("Couldn't open {}: {e}", p.display()));
            }
        }
    });
}

/// Project folder (mirror or linked) containing `file`, as (project id, path inside the project).
fn project_of_file(shared: &Shared, file: &Path) -> Option<(String, String)> {
    let st = shared.status.lock().unwrap().clone();
    let file = file.canonicalize().unwrap_or_else(|_| file.to_path_buf());
    st.projects.iter().find_map(|p| {
        let dir = PathBuf::from(p.folder.as_ref()?);
        let dir = dir.canonicalize().unwrap_or(dir);
        let rel = file.strip_prefix(&dir).ok()?;
        let rel: String = rel.to_string_lossy().nfc_string();
        Some((p.id.clone(), rel))
    })
}

trait Nfc {
    fn nfc_string(&self) -> String;
}
impl Nfc for str {
    fn nfc_string(&self) -> String {
        use unicode_normalization::UnicodeNormalization;
        self.nfc().collect()
    }
}

fn navigate_main(app: &AppHandle, url: String) {
    let a = app.clone();
    let _ = app.run_on_main_thread(move || {
        show_main(&a);
        if let (Some(w), Ok(u)) = (a.get_webview_window("main"), Url::parse(&url)) {
            let _ = w.navigate(u);
        }
    });
}

/// Open project `pid` with the doc at `rel` selected (`/project/:id?doc=<docId>#cl-line=1`).
fn open_in_project(app: &AppHandle, shared: &Shared, pid: &str, rel: &str) -> Result<(), String> {
    let client = local_client(shared);
    let mut doc = None;
    for _ in 0..20 {
        // a just-created file may need one folder sync pass first
        if let Ok(m) = client.manifest(pid) {
            doc = m.entries.iter().find(|e| e.path == rel && e.kind == cloudleaf_sync::types::Kind::Doc).map(|e| e.id.clone());
            if doc.is_some() || m.entries.iter().any(|e| e.path == rel) {
                break;
            }
        }
        shared.send(Command::SyncNow);
        std::thread::sleep(Duration::from_millis(500));
    }
    let url = match doc {
        Some(d) => shared.editor_url(&format!("/project/{pid}?doc={d}#cl-line=1")),
        None => shared.editor_url(&format!("/project/{pid}")),
    };
    navigate_main(app, url);
    Ok(())
}

fn open_one(app: &AppHandle, shared: &Arc<Shared>, file: &Path) -> Result<(), String> {
    if let Some((pid, rel)) = project_of_file(shared, file) {
        return open_in_project(app, shared, &pid, &rel);
    }
    if file.is_dir() {
        return Err("open a .tex file, not a folder".into());
    }
    let folder = file.parent().ok_or("no parent folder")?.to_path_buf();
    let fname = file.file_name().ok_or("no file name")?.to_string_lossy().nfc_string();
    let folder_name = folder.file_name().map(|n| n.to_string_lossy().nfc_string()).unwrap_or_else(|| "Imported".into());
    let (count, bytes) = folder_size(&folder, 5000);
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogResult};
    let folder_btn = "Import Its Folder";
    let file_btn = "Import Just This File";
    let choice = app
        .dialog()
        .message(format!(
            "“{fname}” isn’t part of a Cloudleaf project yet.\n\nImport its folder “{folder_name}” as a new project ({count}{} files, {:.1} MB; main document = {fname}), or import just this file?",
            if count >= 5000 { "+" } else { "" },
            bytes as f64 / 1e6
        ))
        .title("Open in Cloudleaf")
        .buttons(MessageDialogButtons::YesNoCancelCustom(folder_btn.into(), file_btn.into(), "Cancel".into()))
        .blocking_show_with_result();
    let as_folder = match choice {
        MessageDialogResult::Custom(ref c) if c == folder_btn => true,
        MessageDialogResult::Yes => true,
        MessageDialogResult::Custom(ref c) if c == file_btn => false,
        MessageDialogResult::No => false,
        _ => return Ok(()),
    };
    let client = local_client(shared);
    let pid = new_object_id();
    let name = if as_folder { folder_name.clone() } else { fname.trim_end_matches(".tex").to_string() };
    client.create_project(&pid, &name, None).map_err(|e| e.to_string())?;
    if as_folder {
        let in_place = app
            .dialog()
            .message(format!(
                "Keep editing in place?\n\n“Sync This Folder”: {} stays the project’s working copy — edits in Cloudleaf and in the folder are synced both ways.\n“Make a Copy”: Cloudleaf imports a copy; the folder is left alone.",
                folder.display()
            ))
            .title("Import folder")
            .buttons(MessageDialogButtons::OkCancelCustom("Sync This Folder".into(), "Make a Copy".into()))
            .blocking_show_with_result();
        let link = matches!(in_place, MessageDialogResult::Ok) || matches!(in_place, MessageDialogResult::Custom(ref c) if c == "Sync This Folder");
        if link {
            // the folder becomes this project's folder target: the orchestrator's first sync merges it in
            let cfg = {
                let mut c = shared.cfg.lock().unwrap();
                c.sync.linked_folders.insert(pid.clone(), folder.clone());
                c.sync.clone()
            };
            shared.save_config();
            shared.send(Command::Config(cfg));
            wait_for_path(&client, &pid, &fname, Duration::from_secs(120));
        } else {
            import_copy(&client, &shared.local_token, &pid, &folder)?;
        }
    } else {
        let bytes = fs_read_text(file)?;
        let mut a = cloudleaf_sync::api::ApiReplica::new(Arc::new(local_client(shared)), &pid, "local");
        use cloudleaf_sync::engine::Replica;
        let content = cloudleaf_sync::types::Content::from_bytes(bytes, cloudleaf_sync::types::Kind::File);
        a.write(&fname, &content, None).map_err(|e| e.to_string())?;
    }
    if fname.ends_with(".tex") {
        let _ = client.set_root_doc(&pid, &fname);
    }
    open_in_project(app, shared, &pid, &fname)
}

fn fs_read_text(p: &Path) -> Result<Vec<u8>, String> {
    std::fs::read(p).map_err(|e| e.to_string())
}

fn folder_size(dir: &Path, cap: usize) -> (usize, u64) {
    let (mut n, mut b) = (0usize, 0u64);
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&d) else { continue };
        for e in rd.flatten() {
            let Ok(t) = e.file_type() else { continue };
            let name = e.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') {
                continue;
            }
            if t.is_dir() {
                stack.push(e.path());
            } else if t.is_file() {
                n += 1;
                b += e.metadata().map(|m| m.len()).unwrap_or(0);
                if n >= cap {
                    return (n, b);
                }
            }
        }
    }
    (n, b)
}

fn new_object_id() -> String {
    // Mongo-style ObjectId: 4-byte seconds + 8 random bytes (same id on every replica)
    format!("{:08x}{}", cloudleaf_sync::now_ms() / 1000, server::random_hex(8))
}

fn wait_for_path(client: &Client, pid: &str, rel: &str, max: Duration) {
    let t = std::time::Instant::now();
    while t.elapsed() < max {
        if client.manifest(pid).is_ok_and(|m| m.entries.iter().any(|e| e.path == rel)) {
            return;
        }
        std::thread::sleep(Duration::from_millis(500));
    }
}

/// One-shot import of a folder (same engine and ignore rules as folder sync, no link kept).
fn import_copy(client: &Client, local_token: &str, pid: &str, folder: &Path) -> Result<(), String> {
    use cloudleaf_sync::{disk::DiskReplica, engine, state::PairState};
    let mut a = cloudleaf_sync::api::ApiReplica::new(Arc::new(server::local_client(client.base(), local_token)), pid, "local");
    let mut b = DiskReplica::new(folder.to_path_buf());
    b.read_only = true;
    let mut st = PairState::default();
    let opts = engine::Options { ignore: true, ..Default::default() };
    for _ in 0..3 {
        let r = engine::sync_pair(&mut a, &mut b, &mut st, &opts).map_err(|e| e.to_string())?;
        if !r.rerun {
            break;
        }
    }
    Ok(())
}

// ------------------------------------------------------------------------------------------ IPC (settings + loading pages only)

#[tauri::command]
fn get_state(shared: State<'_, Arc<Shared>>) -> Value {
    let cfg = shared.cfg.lock().unwrap().clone();
    let cookie = shared.cookie.lock().unwrap().clone();
    let signed_in = shared.cloud_is_loopback() || cookie.as_deref().is_some_and(|c| !keychain::jwt_expired(c));
    let expires = cookie.as_deref().and_then(keychain::jwt_exp);
    json!({
        "config": cfg,
        "status": *shared.status.lock().unwrap(),
        "server": *shared.server.lock().unwrap(),
        "signedIn": signed_in,
        "loginExpires": expires.map(|e| e * 1000),
        "repoDefault": default_repo(),
        "builtInServer": server::ServerKit::bundled().is_some(),
        "version": env!("CARGO_PKG_VERSION"),
        "dataDir": shared.data_dir,
        "compile": compile_state(&shared),
        "storagePresets": storage_presets(),
    })
}

fn compile_state(shared: &Shared) -> Value {
    let tl = texlive(shared);
    let runner = shared.runner.lock().unwrap().clone();
    let (native, docker, cloud) = runner.as_ref().map(|r| r.available()).unwrap_or_default();
    let (dl, disk) = cloudleaf_sync::texlive::estimated_bytes();
    json!({
        "engine": *shared.engine.lock().unwrap(),
        "native": native, "docker": docker, "dockerInstalled": server::find_docker().is_some(), "cloud": cloud,
        "texlive": tl.status(), "texliveRoot": tl.root,
        "installing": shared.tl_installing.load(Ordering::SeqCst),
        "progress": *shared.tl_progress.lock().unwrap(),
        "installError": *shared.tl_error.lock().unwrap(),
        "downloadBytes": dl, "diskBytes": disk,
        "msFonts": tl.ms_fonts_status(),
        "msFontsInstalling": shared.msfonts_installing.load(Ordering::SeqCst),
        "msFontsError": *shared.msfonts_error.lock().unwrap(),
        "runner": runner.map(|r| r.status.lock().unwrap().clone()),
        "shellEscape": compile::CompileSettings::load(&shared.data_dir).shell_escape,
    })
}

/// Cloud-drive folders offered as folder targets (Google Drive, OneDrive, Dropbox, Box… via
/// ~/Library/CloudStorage, plus iCloud Drive).
fn storage_presets() -> Vec<Value> {
    let Some(home) = dirs::home_dir() else { return vec![] };
    let mut out = vec![];
    if let Ok(rd) = std::fs::read_dir(home.join("Library/CloudStorage")) {
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            let label = if name.starts_with("GoogleDrive") {
                "Google Drive"
            } else if name.starts_with("OneDrive") {
                "OneDrive"
            } else if name.starts_with("Dropbox") {
                "Dropbox"
            } else if name.starts_with("Box") {
                "Box"
            } else {
                "Cloud storage"
            };
            // Google Drive mounts "My Drive" inside the account folder
            let base = if e.path().join("My Drive").is_dir() { e.path().join("My Drive") } else { e.path() };
            out.push(json!({"label": format!("{label} ({})", name.split_once('-').map(|x| x.1).unwrap_or(&name)), "path": base.join("Cloudleaf")}));
        }
    }
    let icloud = home.join("Library/Mobile Documents/com~apple~CloudDocs");
    if icloud.is_dir() {
        out.push(json!({"label": "iCloud Drive", "path": icloud.join("Cloudleaf")}));
    }
    out.push(json!({"label": "Documents (this Mac only)", "path": home.join("Documents/Cloudleaf")}));
    out
}

/// UI errors (bundled pages) → <data>/logs/ui.log, so a run can be checked for e.g. ACL denials.
fn ui_log(shared: &Shared, msg: &str) {
    use std::io::Write;
    let path = shared.data_dir.join("logs/ui.log");
    let _ = std::fs::create_dir_all(path.parent().unwrap());
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "{} {}", chrono::Local::now().format("%F %T"), msg.chars().take(500).collect::<String>());
    }
}

#[tauri::command]
fn report_error(shared: State<'_, Arc<Shared>>, message: String) {
    ui_log(&shared, &message);
}

/// Per-project opt-in to unrestricted `\\write18` (-shell-escape) for native compiles. Only this
/// command (the local user, in Settings) changes it; a project or compile request never can.
#[tauri::command]
fn set_shell_escape(shared: State<'_, Arc<Shared>>, project: String, on: bool) -> Result<(), String> {
    if project.is_empty() || project.len() > 64 || !project.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("invalid project id".into());
    }
    let mut s = compile::CompileSettings::load(&shared.data_dir);
    s.set_shell_escape(&project, on);
    s.save(&shared.data_dir)?;
    ui_log(&shared, &format!("shell escape {} for project {project}", if on { "enabled" } else { "disabled" }));
    Ok(())
}

#[tauri::command]
fn set_compile_engine(shared: State<'_, Arc<Shared>>, engine: EngineChoice) {
    *shared.engine.lock().unwrap() = engine;
    shared.cfg.lock().unwrap().compile_engine = engine;
    shared.save_config();
}

/// Download + install TeX Live 2025 (resumable; progress via get_state).
#[tauri::command]
fn install_texlive(shared: State<'_, Arc<Shared>>) {
    let shared = shared.inner().clone();
    if shared.tl_installing.swap(true, Ordering::SeqCst) {
        return;
    }
    *shared.tl_error.lock().unwrap() = None;
    std::thread::spawn(move || {
        let tl = texlive(&shared);
        let s2 = shared.clone();
        let progress = move |p: TlProgress| *s2.tl_progress.lock().unwrap() = Some(p);
        let source = TlSource::Download { mirror: cloudleaf_sync::texlive::DEFAULT_MIRROR.into() };
        if let Err(e) = tl.install(source, &progress) {
            *shared.tl_error.lock().unwrap() = Some(e);
        } else {
            notify("Cloudleaf", "TeX Live 2025 is installed — compiles now run on this Mac.");
        }
        shared.tl_installing.store(false, Ordering::SeqCst);
    });
}

/// First-run answer: where to keep projects in sync.
#[tauri::command]
fn finish_setup(app: AppHandle, shared: State<'_, Arc<Shared>>, cloud: bool, cloud_url: Option<String>, folder: Option<String>) -> Result<(), String> {
    let url = match cloud_url.filter(|u| !u.trim().is_empty()) {
        Some(u) => Some(normalize_cloud_url(&u)?),
        None if cloud && shared.cfg.lock().unwrap().sync.cloud_url.trim().is_empty() => return Err("Enter the address of your Cloudleaf server, or choose “Only on this Mac”.".into()),
        None => None,
    };
    let cfg = {
        let mut c = shared.cfg.lock().unwrap();
        if let Some(u) = url {
            c.sync.cloud_url = u.clone();
            *shared.cloud_url.lock().unwrap() = u;
        }
        c.sync.cloud_sync = cloud;
        if let Some(f) = folder.filter(|f| !f.trim().is_empty()) {
            let p = PathBuf::from(f.trim());
            let _ = std::fs::create_dir_all(&p);
            c.sync.mirror_root = Some(p);
        }
        c.setup_done = true;
        c.sync.clone()
    };
    shared.save_config();
    shared.load_cookie();
    shared.send(Command::Config(cfg));
    bootstrap(app);
    Ok(())
}

/// `https://host[/path]` (http only for 127.0.0.1/localhost), without a trailing slash.
fn normalize_cloud_url(u: &str) -> Result<String, String> {
    let mut u = u.trim().trim_end_matches('/').to_string();
    if !u.contains("://") {
        u = format!("https://{u}");
    }
    let parsed = Url::parse(&u).map_err(|_| "Invalid server address".to_string())?;
    let loopback = matches!(parsed.host_str(), Some("127.0.0.1") | Some("localhost"));
    if parsed.scheme() != "https" && !(parsed.scheme() == "http" && loopback) {
        return Err("The server address must start with https:// (http:// only for 127.0.0.1)".into());
    }
    Ok(u)
}

#[tauri::command]
fn unlink_folder(shared: State<'_, Arc<Shared>>, project: String) {
    let cfg = {
        let mut c = shared.cfg.lock().unwrap();
        c.sync.linked_folders.remove(&project);
        c.sync.clone()
    };
    shared.save_config();
    shared.send(Command::Config(cfg));
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SettingsPatch {
    cloud_url: Option<String>,
    cloud_sync: Option<bool>,
    mirror_all: Option<bool>,
    owner_email: Option<String>,
    repo_path: Option<String>,
    launch_at_login: Option<bool>,
}

#[tauri::command]
fn save_settings(app: AppHandle, shared: State<'_, Arc<Shared>>, patch: SettingsPatch) -> Result<(), String> {
    use tauri_plugin_autostart::ManagerExt;
    let mut need_bootstrap = false;
    let sync_cfg = {
        let mut c = shared.cfg.lock().unwrap();
        if let Some(u) = patch.cloud_url {
            let u = if u.trim().is_empty() { String::new() } else { normalize_cloud_url(&u)? };
            c.sync.cloud_url = u.clone();
            *shared.cloud_url.lock().unwrap() = u;
        }
        if let Some(v) = patch.cloud_sync {
            c.sync.cloud_sync = v;
        }
        if let Some(v) = patch.mirror_all {
            c.sync.mirror_all = v;
        }
        if let Some(e) = patch.owner_email {
            let e = e.trim().to_lowercase();
            if !e.is_empty() && c.owner_email.as_deref() != Some(e.as_str()) {
                c.owner_email = Some(e);
                need_bootstrap = true;
            }
        }
        if let Some(r) = patch.repo_path {
            c.repo_path = if r.trim().is_empty() { None } else { Some(PathBuf::from(r.trim())) };
        }
        if let Some(l) = patch.launch_at_login {
            c.launch_at_login = l;
            let al = app.autolaunch();
            let _ = if l { al.enable() } else { al.disable() };
        }
        c.sync.clone()
    };
    shared.save_config();
    shared.load_cookie();
    shared.send(Command::Config(sync_cfg));
    if need_bootstrap {
        bootstrap(app.clone());
    }
    refresh_tray(&app);
    Ok(())
}

#[tauri::command]
fn set_project(shared: State<'_, Arc<Shared>>, id: String, mirror: Option<bool>, cloud: Option<bool>) {
    let cfg = {
        let mut c = shared.cfg.lock().unwrap();
        if let Some(m) = mirror {
            c.sync.mirror_projects.insert(id.clone(), m);
        }
        if let Some(cl) = cloud {
            if cl {
                c.sync.cloud_excluded.remove(&id);
            } else {
                c.sync.cloud_excluded.insert(id.clone());
            }
        }
        c.sync.clone()
    };
    shared.save_config();
    shared.send(Command::Config(cfg));
}

#[tauri::command]
async fn choose_root(app: AppHandle) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let picked = app.dialog().file().set_title("Choose the folder Cloudleaf mirrors your projects into").blocking_pick_folder();
    let Some(p) = picked.and_then(|f| f.into_path().ok()) else { return Ok(None) };
    let shared = app.state::<Arc<Shared>>();
    let cfg = {
        let mut c = shared.cfg.lock().unwrap();
        c.sync.mirror_root = Some(p.clone());
        c.sync.clone()
    };
    shared.save_config();
    shared.send(Command::Config(cfg));
    Ok(Some(p.display().to_string()))
}

#[tauri::command]
fn clear_root(shared: State<'_, Arc<Shared>>) {
    let cfg = {
        let mut c = shared.cfg.lock().unwrap();
        c.sync.mirror_root = None;
        c.sync.clone()
    };
    shared.save_config();
    shared.send(Command::Config(cfg));
}

#[tauri::command]
fn sync_now(shared: State<'_, Arc<Shared>>) {
    shared.send(Command::SyncNow);
}

#[tauri::command]
fn set_paused(app: AppHandle, shared: State<'_, Arc<Shared>>, paused: bool) {
    let cfg = {
        let mut c = shared.cfg.lock().unwrap();
        c.sync.paused = paused;
        c.sync.clone()
    };
    shared.save_config();
    shared.send(Command::Config(cfg));
    refresh_tray(&app);
}

#[tauri::command]
fn approve(shared: State<'_, Arc<Shared>>, project: String) {
    shared.notified.lock().unwrap().retain(|k| !k.starts_with(&format!("pending:{project}")));
    shared.send(Command::Approve { pair: "mirror".into(), project });
}

#[tauri::command]
fn reset_mirror(shared: State<'_, Arc<Shared>>, project: String) {
    shared.send(Command::ResetMirror(project));
}

#[tauri::command]
fn open_folder(shared: State<'_, Arc<Shared>>, path: Option<String>) {
    match path {
        Some(p) => open_path(Path::new(&p)),
        None => {
            if let Some(r) = shared.cfg.lock().unwrap().sync.mirror_root.clone() {
                open_path(&r);
            }
        }
    }
}

#[tauri::command]
fn sign_in(app: AppHandle) {
    open_signin(&app);
}

#[tauri::command]
fn sign_out(shared: State<'_, Arc<Shared>>) {
    keychain::delete(&shared.cloud_host());
    *shared.cookie.lock().unwrap() = None;
    shared.send(Command::CloudAuthChanged);
}

#[tauri::command]
fn restart_local_server(app: AppHandle) {
    restart_server(&app);
}

/// Settings → Compiler → Microsoft core fonts. `accept` must be the user's explicit EULA acceptance
/// (unticked checkbox by default); the download runs on a thread, progress via get_state.
#[tauri::command]
fn install_ms_fonts(shared: State<'_, Arc<Shared>>, accept: bool) -> Result<(), String> {
    if !accept {
        return Err("Accept the Microsoft core fonts EULA first.".into());
    }
    if shared.msfonts_installing.swap(true, Ordering::SeqCst) {
        return Ok(());
    }
    *shared.msfonts_error.lock().unwrap() = None;
    let sh = shared.inner().clone();
    std::thread::spawn(move || {
        let tl = texlive(&sh);
        let s2 = sh.clone();
        let r = tl.install_ms_fonts(true, &move |p| *s2.tl_progress.lock().unwrap() = Some(p));
        *sh.tl_progress.lock().unwrap() = None;
        *sh.msfonts_error.lock().unwrap() = r.err();
        sh.msfonts_installing.store(false, Ordering::SeqCst);
    });
    Ok(())
}

#[tauri::command]
fn open_ms_fonts_eula(shared: State<'_, Arc<Shared>>) {
    open_url(texlive(&shared).ms_fonts_status().eula_url);
}

#[tauri::command]
fn remove_ms_fonts(shared: State<'_, Arc<Shared>>) -> Result<(), String> {
    if shared.msfonts_installing.load(Ordering::SeqCst) {
        return Err("The fonts are being installed.".into());
    }
    texlive(&shared).remove_ms_fonts()
}

#[tauri::command]
fn check_updates(app: AppHandle) {
    check_for_updates(app, true);
}

#[tauri::command]
fn open_editor(app: AppHandle) {
    show_main(&app);
}

#[tauri::command]
fn show_log(shared: State<'_, Arc<Shared>>) {
    open_path(&shared.data_dir.join("logs/server.log"));
}

// ------------------------------------------------------------------------------------------ entry

/// Test hooks (`CLOUDLEAF_DATA_DIR`, `CLOUDLEAF_TEST_OPEN`) are honoured only by debug builds; release
/// builds ignore the environment.
fn test_hook(name: &str) -> Option<String> {
    if cfg!(debug_assertions) {
        std::env::var(name).ok().filter(|v| !v.is_empty())
    } else {
        None
    }
}

pub fn run() {
    // CLOUDLEAF_DATA_DIR: separate profile for testing — debug builds only; release builds always use
    // ~/Library/Application Support/Cloudleaf
    let data_dir = test_hook("CLOUDLEAF_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| dirs::data_dir().unwrap_or_else(|| PathBuf::from("/tmp")).join("Cloudleaf"));
    let _ = std::fs::create_dir_all(&data_dir);
    let cfg: AppConfig = cloudleaf_sync::state::load_json(&data_dir.join("config.json")).unwrap_or_default();
    let shared = Arc::new(Shared {
        data_dir: data_dir.clone(),
        cloud_url: Arc::new(Mutex::new(cfg.sync.cloud_url.clone())),
        cfg: Mutex::new(cfg),
        status: Mutex::new(Status::default()),
        server: Mutex::new(ServerInfo::default()),
        local_server: Mutex::new(None),
        tx: Mutex::new(None),
        cookie: Mutex::new(None),
        tray: Mutex::new(None),
        notified: Mutex::new(Default::default()),
        signin_open: AtomicBool::new(false),
        bootstrapping: AtomicBool::new(false),
        runner: Mutex::new(None),
        compile_token: server::random_hex(24),
        engine: Arc::new(Mutex::new(EngineChoice::Auto)),
        docker_ok: Arc::new(AtomicBool::new(false)),
        docker_image_cache: Mutex::new(None),
        tl_progress: Mutex::new(None),
        tl_error: Mutex::new(None),
        tl_installing: AtomicBool::new(false),
        msfonts_installing: AtomicBool::new(false),
        msfonts_error: Mutex::new(None),
        pending_opens: Mutex::new(vec![]),
        ui_token: server::random_hex(16),
        local_token: server::new_session_token(),
    });
    *shared.engine.lock().unwrap() = shared.cfg.lock().unwrap().compile_engine;
    shared.load_cookie();
    shared.save_config();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_window_state::Builder::default().with_denylist(&["signin"]).build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, None))
        .manage(shared.clone())
        .invoke_handler(tauri::generate_handler![
            get_state, save_settings, set_project, choose_root, clear_root, sync_now, set_paused, approve, reset_mirror,
            open_folder, sign_in, sign_out, restart_local_server, open_editor, show_log, set_compile_engine, set_shell_escape, install_texlive,
            finish_setup, unlink_folder, report_error, check_updates, install_ms_fonts, remove_ms_fonts, open_ms_fonts_eula
        ])
        .menu(build_app_menu)
        .on_menu_event(|app, ev| on_menu(app, ev.id().as_ref()))
        .on_window_event(|w, ev| {
            // closing the editor window keeps Cloudleaf running in the menu bar (⌘Q quits)
            if let WindowEvent::CloseRequested { api, .. } = ev {
                if w.label() == "main" {
                    api.prevent_close();
                    let _ = w.hide();
                }
            }
        })
        .setup(move |app| {
            let handle = app.handle().clone();
            build_tray(&handle)?;
            let lp = shared.cfg.lock().unwrap().local_port;
            if let Err(e) = spawn_ui_server(&handle, ui_port(lp), shared.ui_token.clone()) {
                eprintln!("cloudleaf: {e}");
            }
            main_window(&handle)?;
            // AI proxy for the local server (adds the stored cloud login; loopback + shared secret only)
            let cfg = shared.cfg.lock().unwrap().clone();
            if let Ok(secrets) = server::load_or_create_secrets(&shared.data_dir.join("server")) {
                let sh = shared.clone();
                let on_auth: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
                    if sh.notified.lock().unwrap().insert("signin".into()) {
                        notify("Cloudleaf", "Sign in again to use AI and cloud sync.");
                    }
                });
                if let Err(e) = server::spawn_ai_proxy(cfg.ai_proxy_port, secrets.ai_proxy_secret, shared.cloud_url.clone(), cookie_source(&shared), on_auth) {
                    eprintln!("cloudleaf: {e}");
                }
            }
            match start_runner(&shared) {
                Ok(r) => *shared.runner.lock().unwrap() = Some(r),
                Err(e) => eprintln!("cloudleaf: {e}"),
            }
            // Docker availability for the optional Docker engine (cheap check every 30 s)
            let dk = shared.docker_ok.clone();
            std::thread::spawn(move || loop {
                dk.store(server::find_docker().is_some() && server::docker_socket_alive(), Ordering::Relaxed);
                std::thread::sleep(Duration::from_secs(30));
            });
            if !shared.cfg.lock().unwrap().setup_done {
                show_settings(&handle);
            }
            // test hook (GUI checks without accessibility access): CLOUDLEAF_TEST_OPEN=settings,signin
            let test_open = test_hook("CLOUDLEAF_TEST_OPEN").unwrap_or_default();
            if test_open.split(',').any(|w| w == "settings") {
                show_settings(&handle);
            }
            if test_open.split(',').any(|w| w == "signin") {
                open_signin(&handle);
            }
            bootstrap(handle.clone());
            refresh_tray(&handle);
            if !cfg!(debug_assertions) && server::ServerKit::bundled().is_some() {
                check_for_updates(handle.clone(), false);
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Cloudleaf");

    app.run(|app, event| match event {
        RunEvent::Reopen { .. } => show_main(app),
        // Finder "Open With → Cloudleaf" / double-click on a .tex associated with Cloudleaf
        RunEvent::Opened { urls } => {
            let paths: Vec<PathBuf> = urls.into_iter().filter_map(|u| u.to_file_path().ok()).filter(|p| p.extension().is_some_and(|e| TEX_EXT.contains(&e.to_string_lossy().to_lowercase().as_str()))).collect();
            if !paths.is_empty() {
                open_files(app, paths);
            }
        }
        RunEvent::Exit => stop_everything(app),
        _ => {}
    });
}
