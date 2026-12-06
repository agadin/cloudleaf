//! `cloudleaf-texlive` — installs/inspects the desktop app's native TeX Live (same code as the app).
//!
//!   cloudleaf-texlive status   --data DIR
//!   cloudleaf-texlive env      --data DIR            (prints the compile environment)
//!   cloudleaf-texlive install  --data DIR [--mirror URL]                 full download install
//!   cloudleaf-texlive install  --data DIR --image IMG [--docker PATH]    dev: trees from the compile image
//!   cloudleaf-texlive packages --data DIR [--mirror URL] PKG...          download+verify+extract only these
//!   cloudleaf-texlive fonts    --data DIR                                free fonts (Liberation, URW) + aliases
//!   cloudleaf-texlive ms-fonts --data DIR [--accept-eula | --remove | --status]
//!       Microsoft core fonts, opt-in: without --accept-eula prints the EULA link and exits 2
//!       (nothing is downloaded); --accept-eula = install_ms_fonts(accepted = true).
use cloudleaf_sync::texlive::{TexLive, TlProgress, TlSource, DEFAULT_MIRROR, MSFONTS_EULA_SUMMARY, MSFONTS_EULA_URL};
use std::path::PathBuf;
use std::sync::Mutex;

fn arg(args: &[String], name: &str) -> Option<String> {
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1).cloned())
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let data = PathBuf::from(arg(&args, "--data").unwrap_or_else(|| {
        eprintln!("--data DIR required");
        std::process::exit(2)
    }));
    let tl = TexLive::new(&data);
    let mirror = arg(&args, "--mirror").unwrap_or_else(|| DEFAULT_MIRROR.to_string());
    let last = Mutex::new((String::new(), 0u64));
    let progress = |p: TlProgress| {
        let mut l = last.lock().unwrap();
        let pct = if p.total > 0 { p.done * 100 / p.total } else { 0 };
        if l.0 != p.phase || pct >= l.1 + 5 || p.phase != "download" {
            if l.0 != p.phase || pct != l.1 {
                eprintln!("[{}] {}% {}", p.phase, pct, p.item);
            }
            *l = (p.phase.clone(), pct);
        }
    };
    let t = std::time::Instant::now();
    let res = match args.first().map(String::as_str) {
        Some("status") => {
            println!("{}", serde_json::to_string(&tl.status()).unwrap());
            Ok(())
        }
        Some("env") => {
            for (k, v) in tl.env() {
                println!("{k}={v}");
            }
            Ok(())
        }
        Some("install") => {
            let src = match arg(&args, "--image") {
                Some(image) => TlSource::DockerImage { docker: PathBuf::from(arg(&args, "--docker").unwrap_or_else(|| "/usr/local/bin/docker".into())), image },
                None => TlSource::Download { mirror },
            };
            tl.install(src, &progress)
        }
        Some("packages") => {
            let names: Vec<&str> = args.iter().skip(1).filter(|a| !a.starts_with("--")).map(String::as_str).filter(|a| *a != data.to_str().unwrap() && *a != mirror).collect();
            tl.install_packages(&mirror, &names, &progress).map(|n| println!("{n} containers"))
        }
        Some("fonts") => tl.install_fonts(&progress),
        Some("ms-fonts") if args.iter().any(|a| a == "--status") => {
            println!("{}", serde_json::to_string(&tl.ms_fonts_status()).unwrap());
            Ok(())
        }
        Some("ms-fonts") if args.iter().any(|a| a == "--remove") => tl.remove_ms_fonts(),
        Some("ms-fonts") => {
            let accepted = args.iter().any(|a| a == "--accept-eula");
            if !accepted {
                eprintln!("{MSFONTS_EULA_SUMMARY}\n\nEULA: {MSFONTS_EULA_URL}\nRe-run with --accept-eula to accept it and install the fonts.");
            }
            tl.install_ms_fonts(accepted, &progress).map_err(|e| {
                if !accepted {
                    std::process::exit(2)
                }
                e
            })
        }
        _ => Err("usage: see the source header".into()),
    };
    eprintln!("({:.1}s)", t.elapsed().as_secs_f32());
    if let Err(e) = res {
        eprintln!("error: {e}");
        std::process::exit(1);
    }
}
