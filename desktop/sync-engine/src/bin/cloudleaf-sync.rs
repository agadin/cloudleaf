//! `cloudleaf-sync` — headless harness for the desktop sync engine (same code as the app).
//!
//!   cloudleaf-sync run   --local URL [--cloud URL | --no-cloud] --state DIR [--mirror-root DIR]
//!                        [--once] [--approve cloud:<id> | mirror:<id>]... [--cloud-cookie-env VAR]
//!                        [--local-token-env VAR]
//!   cloudleaf-sync serve (--repo DIR | --kit DIR) --data DIR --port N --ai-port N --email ADDR
//!                        [--compile-port N] [--engine auto|native|docker|cloud] [--latexmk PATH]
//!                        [--docker-image IMAGE] [--local-token-env VAR]
//!
//! The local server refuses requests without its session token (64 hex chars). `serve` takes it from
//! the env var named by --local-token-env (else a random one nobody else knows); `run` sends it, e.g.
//!   export CLOUDLEAF_LOCAL_TOKEN=$(openssl rand -hex 32)
//!   cloudleaf-sync serve … --local-token-env CLOUDLEAF_LOCAL_TOKEN
//!   cloudleaf-sync run --local http://127.0.0.1:N … --local-token-env CLOUDLEAF_LOCAL_TOKEN
//!
//! `run --once` runs rounds until nothing changes and prints the status as JSON; without --once it
//! keeps running (polling + folder watching) and prints activity lines. `serve` starts the local
//! Cloudleaf server exactly as the app does and stops it on Ctrl-C / stdin EOF.
use cloudleaf_sync::api::CookieSource;
use cloudleaf_sync::orchestrator::{self, Command, Config, Orchestrator};
use cloudleaf_sync::compile::{self, EngineChoice, NativeTex, RunnerDeps};
use cloudleaf_sync::server::{self, LocalServer, ServerConfig};
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

fn arg(args: &[String], name: &str) -> Option<String> {
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1).cloned())
}
fn args_all(args: &[String], name: &str) -> Vec<String> {
    args.iter().enumerate().filter(|(_, a)| *a == name).filter_map(|(i, _)| args.get(i + 1).cloned()).collect()
}
fn die(msg: &str) -> ! {
    eprintln!("cloudleaf-sync: {msg}");
    std::process::exit(2)
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("run") => run(&args),
        Some("serve") => serve(&args),
        _ => die("usage: cloudleaf-sync run|serve … (see source header)"),
    }
}

fn run(args: &[String]) {
    let local = arg(args, "--local").unwrap_or_else(|| die("--local URL required"));
    let state = PathBuf::from(arg(args, "--state").unwrap_or_else(|| die("--state DIR required")));
    let no_cloud = args.iter().any(|a| a == "--no-cloud");
    let mut config = Config { cloud_sync: !no_cloud, mirror_root: arg(args, "--mirror-root").map(PathBuf::from), ..Default::default() };
    if let Some(c) = arg(args, "--cloud") {
        config.cloud_url = c;
    }
    // the cookie (if any) comes from an env var; never printed
    let cookie: Option<CookieSource> = arg(args, "--cloud-cookie-env").map(|var| {
        let f: CookieSource = Arc::new(move || std::env::var(&var).ok());
        f
    });
    let local_auth = local_token(args).map(|t| server::local_auth(&t));
    let mut orch = Orchestrator::new(config.clone(), &local, local_auth, cookie, state);
    for a in args_all(args, "--approve") {
        let (pair, id) = a.split_once(':').unwrap_or_else(|| die("--approve pair:id"));
        orch.approve(pair, id);
    }
    if args.iter().any(|a| a == "--once") {
        // rounds until one changes nothing (conflict copies etc. need a few hops: folder → local → cloud)
        for _ in 0..10 {
            orch.changed_since_reset = false;
            orch.cloud_round(true);
            orch.mirror_round(&HashSet::new(), true);
            orch.kick_cloud.clear();
            orch.kick_mirror.clear();
            if !orch.changed_since_reset {
                break;
            }
        }
        println!("{}", serde_json::to_string_pretty(&orch.status).unwrap());
        return;
    }
    let (tx, rx) = std::sync::mpsc::channel();
    let tx2 = tx.clone();
    std::thread::spawn(move || {
        // stdin EOF → shut down (lets a parent stop us cleanly)
        let mut s = String::new();
        while std::io::stdin().read_line(&mut s).map(|n| n > 0).unwrap_or(false) {
            if s.trim() == "sync" {
                let _ = tx2.send(Command::SyncNow);
            }
            s.clear();
        }
        let _ = tx2.send(Command::Shutdown);
    });
    let last = std::sync::Mutex::new(String::new());
    orchestrator::run(orch, rx, tx, move |st| {
        // activity is a sliding window: print the lines after the last one we printed
        let mut last = last.lock().unwrap();
        let from = st.activity.iter().rposition(|l| *l == *last).map(|i| i + 1).unwrap_or(0);
        for line in &st.activity[from..] {
            println!("{line}");
        }
        if let Some(l) = st.activity.last() {
            *last = l.clone();
        }
        eprintln!("[status] {} cloud={} mirror={}", st.summary(), st.cloud.state, st.mirror.state);
    });
}

/// The local server's session token from the env var named by `--local-token-env` (never printed).
fn local_token(args: &[String]) -> Option<String> {
    let var = arg(args, "--local-token-env")?;
    let t = std::env::var(&var).unwrap_or_else(|_| die(&format!("--local-token-env: ${var} is not set")));
    if t.len() < 64 || !t.bytes().all(|b| b.is_ascii_hexdigit()) {
        die("the local session token must be at least 64 hex characters (openssl rand -hex 32)");
    }
    Some(t)
}

fn serve(args: &[String]) {
    let port: u16 = arg(args, "--port").and_then(|p| p.parse().ok()).unwrap_or_else(|| die("--port N required"));
    let compile_port: u16 = arg(args, "--compile-port").and_then(|p| p.parse().ok()).unwrap_or(port + 100);
    let token = server::random_hex(24);
    let engine: EngineChoice = arg(args, "--engine").map(|e| serde_json::from_value(serde_json::Value::String(e)).unwrap_or_else(|_| die("bad --engine"))).unwrap_or_default();
    let latexmk = arg(args, "--latexmk").map(PathBuf::from);
    let docker_image = arg(args, "--docker-image");
    let data = PathBuf::from(arg(args, "--data").unwrap_or_else(|| die("--data DIR required")));
    // native = the app-managed TeX Live in <data>/texlive-2025 (or a given latexmk, for tests)
    let tl = cloudleaf_sync::texlive::TexLive::new(&data);
    let native: Arc<dyn Fn() -> Option<NativeTex> + Send + Sync> = Arc::new(move || {
        if let Some(l) = latexmk.clone() {
            let path = format!("{}:/usr/bin:/bin:/usr/sbin:/sbin", l.parent()?.display());
            return Some(NativeTex { latexmk: l, env: vec![("PATH".into(), path)] });
        }
        matches!(tl.status(), cloudleaf_sync::texlive::TlStatus::Installed { .. }).then(|| NativeTex { latexmk: tl.latexmk(), env: tl.env() })
    });
    let docker: Arc<dyn Fn() -> Option<(PathBuf, String)> + Send + Sync> = Arc::new(move || Some((server::find_docker()?, docker_image.clone()?)));
    let runner = compile::spawn_runner(
        compile_port,
        RunnerDeps {
            data_dir: data.clone(),
            local_port: port,
            token: token.clone(),
            engine: Arc::new(std::sync::Mutex::new(engine)),
            native,
            docker,
            cloud: Arc::new(|| None),
            flush_cloud: Arc::new(|_| Err("no cloud in serve mode".into())),
            idle: Duration::from_secs(300),
        },
    )
    .unwrap_or_else(|e| die(&e));
    let cfg = ServerConfig {
        compile_port,
        compile_token: token,
        session_token: local_token(args).unwrap_or_else(server::new_session_token),
        kit: arg(args, "--kit").map(PathBuf::from),
        repo: PathBuf::from(arg(args, "--repo").or_else(|| arg(args, "--kit").map(|_| ".".into())).unwrap_or_else(|| die("--repo DIR (or --kit DIR) required"))),
        data_dir: data,
        port,
        ai_proxy_port: arg(args, "--ai-port").and_then(|p| p.parse().ok()).unwrap_or_else(|| die("--ai-port N required")),
        owner_email: arg(args, "--email").unwrap_or_else(|| die("--email required")),
    };
    let pre = server::check_prereqs(&cfg.repo, cfg.kit.as_deref());
    eprintln!("prereqs: node={:?} docker={:?} docker_running={} blocking={:?}", pre.node, pre.docker, pre.docker_running, pre.blocking);
    let t = std::time::Instant::now();
    let mut srv = LocalServer::start(&cfg, &pre).unwrap_or_else(|e| die(&e));
    if let Err(e) = srv.wait_ready(Duration::from_secs(180)) {
        die(&e);
    }
    println!("ready {} in {:.1}s (containers: {})", srv.url, t.elapsed().as_secs_f32(), srv.containers);
    let mut s = String::new();
    while std::io::stdin().read_line(&mut s).map(|n| n > 0).unwrap_or(false) {
        s.clear();
    }
    srv.stop();
    runner.stop_docker();
    println!("stopped");
}
