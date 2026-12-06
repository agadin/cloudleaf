//! Native TeX Live 2025 for the desktop app: the same TeX as the cloud compile container, without
//! Docker.
//!
//! Parity with the compile image (compiler/Dockerfile, `texlive/texlive:TL2025-historic`):
//! * **Packages**: exactly the 4760 packages installed in the image (`desktop/texlive/packages.txt`,
//!   generated from the image's `tlpkg/texlive.tlpdb`) at exactly the image's revisions: the image
//!   was built from the frozen TL2025 `tlnet-final`, whose `texlive.tlpdb` is pinned below by sha256
//!   (every package revision matches the image's tlpdb). Every container is verified against that
//!   tlpdb's sha512 `containerchecksum`.
//! * **Binaries**: the matching `<pkg>.universal-darwin` containers from the same tlnet-final.
//! * **Generated config**: `fmtutil.cnf`, `updmap.cfg`, `language.{dat,def,dat.lua}` and the root
//!   `texmf.cnf` are copied from the image (`desktop/texlive/generated/`), so the same
//!   formats/hyphenation patterns/maps are built. **Deliberate deviation**: the image has
//!   `shell_escape = t`; the desktop install gets `shell_escape = p` (restricted list only), enforced
//!   by [`harden_texmf_cnf`] at install time and on existing installs, because here TeX runs as the
//!   user on their Mac, not in a container. (Compiles also pass `-no-shell-escape` unless the user
//!   opted the project in, see compile.rs.)
//! * **latexmk**: the image's system rc (compiler/rootfs/latexmkrc, incl. `xdvipdfmx -z 6`) at
//!   LATEXMKRCSYS, passed explicitly with `-norc -r <it>` by compile.rs, so neither the user's
//!   ~/.latexmkrc nor a project's latexmkrc/.latexmkrc (Perl) is ever read.
//! * **Fonts**: the image's free fonts — Liberation 2.1.5 (SIL OFL 1.1, metric-compatible with
//!   Arial / Times New Roman / Courier New, Debian `fonts-liberation2`) and URW base35 — plus the same
//!   `fontspec.cfg` aliases as an image built with `INCLUDE_MS_FONTS=0`
//!   (compiler/rootfs/fonts/fontspec.cfg), kept inside the install (OSFONTDIR); nothing is installed
//!   into ~/Library/Fonts.
//! * **Microsoft core fonts**: never part of the default install (their EULA forbids redistributing
//!   them as part of a product). [`TexLive::install_ms_fonts`] downloads them from Microsoft's original
//!   installers only after the user accepted the EULA ([`MSFONTS_EULA_URL`]); that is the equivalent
//!   of an image built with `INCLUDE_MS_FONTS=1` (same files and sha256s).
//!
//! Two sources: [`TlSource::Download`] (product: ~1.7 GB from the TL2025 historic archive, resumable)
//! and [`TlSource::DockerImage`] (dev machines that already have the compile image: copies the trees
//! out of it once and downloads only the macOS binaries).
use sha2::{Digest, Sha256, Sha512};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::Duration;

pub const TL_YEAR: &str = "2025";
/// Frozen final TL2025 repository (TeX Live historic archive).
pub const DEFAULT_MIRROR: &str = "https://ftp.math.utah.edu/pub/tex/historic/systems/texlive/2025/tlnet-final";
pub const TLPDB_REL: &str = "tlpkg/texlive.tlpdb";
/// sha256 of tlnet-final's `tlpkg/texlive.tlpdb` (20 189 437 bytes, fetched 2026-12-05).
pub const TLPDB_SHA256: &str = "74b5744d2ff1386138d5361d3af49179f921dbbc953e449324d99448af092f41";
pub const ARCH: &str = "universal-darwin";
const PACKAGES: &str = include_str!("../../texlive/packages.txt");
const LATEXMKRC: &str = include_str!("../../../compiler/rootfs/latexmkrc");
/// (path inside the install, content) — verbatim from the compile image.
const GENERATED: &[(&str, &str)] = &[
    ("texmf.cnf", include_str!("../../texlive/generated/texmf.cnf")),
    ("texmf-dist/web2c/fmtutil.cnf", include_str!("../../texlive/generated/fmtutil.cnf")),
    ("texmf-dist/web2c/updmap.cfg", include_str!("../../texlive/generated/updmap.cfg")),
    ("texmf-var/tex/generic/config/language.dat", include_str!("../../texlive/generated/language.dat")),
    ("texmf-var/tex/generic/config/language.def", include_str!("../../texlive/generated/language.def")),
    ("texmf-var/tex/generic/config/language.dat.lua", include_str!("../../texlive/generated/language.dat.lua")),
];
/// Microsoft core fonts: same files/sha256s as compiler/Dockerfile (msfonts-1 stage). Opt-in only:
/// see [`TexLive::install_ms_fonts`].
pub const MSFONTS_URL: &str = "https://downloads.sourceforge.net/corefonts/";
pub const MSFONTS: &[(&str, &str)] = &[
    ("andale32.exe", "0524fe42951adc3a7eb870e32f0920313c71f170c859b5f770d82b4ee111e970"),
    ("arial32.exe", "85297a4d146e9c87ac6f74822734bdee5f4b2a722d7eaa584b7f2cbf76f478f6"),
    ("arialb32.exe", "a425f0ffb6a1a5ede5b979ed6177f4f4f4fdef6ae7c302a7b7720ef332fec0a8"),
    ("comic32.exe", "9c6df3feefde26d4e41d4a4fe5db2a89f9123a772594d7f59afd062625cd204e"),
    ("courie32.exe", "bb511d861655dde879ae552eb86b134d6fae67cb58502e6ff73ec5d9151f3384"),
    ("georgi32.exe", "2c2c7dcda6606ea5cf08918fb7cd3f3359e9e84338dc690013f20cd42e930301"),
    ("impact32.exe", "6061ef3b7401d9642f5dfdb5f2b376aa14663f6275e60a51207ad4facf2fccfb"),
    ("times32.exe", "db56595ec6ef5d3de5c24994f001f03b2a13e37cee27bc25c58f6f43e8f807ab"),
    ("trebuc32.exe", "5a690d9bb8510be1b8b4fe49f1f2319651fe51bbe54775ddddd8ef0bd07fdac9"),
    ("verdan32.exe", "c1cb61255e363166794e47664e2f21af8e3a26cb6346eb8d2ae2fa85dd5aad96"),
    ("webdin32.exe", "64595b5abc1080fba8610c5c34fab5863408e806aafe84653ca8575bed17d75a"),
];
/// The EULA the user must accept before [`TexLive::install_ms_fonts`] (the same text ships inside
/// each installer as `Licen.TXT`).
pub const MSFONTS_EULA_URL: &str = "https://corefonts.sourceforge.net/eula.htm";
/// Short text for the opt-in dialog (show it with a link to [`MSFONTS_EULA_URL`]).
pub const MSFONTS_EULA_SUMMARY: &str = "The Microsoft core fonts for the Web (Arial, Times New Roman, Courier New, Georgia, Verdana, Trebuchet MS, Comic Sans MS, Impact, Andale Mono, Webdings) are not part of Cloudleaf. Cloudleaf can download Microsoft's original installers for you and install the fonts for this Mac's TeX Live only. They are licensed to you by Microsoft under the End-User License Agreement for Microsoft Software (TrueType core fonts for the Web), which you must accept to continue. Without them, Arial, Times New Roman and Courier New are replaced by the metric-compatible Liberation fonts.";
/// Error returned by [`TexLive::install_ms_fonts`] when the EULA was not accepted.
pub const MSFONTS_NOT_ACCEPTED: &str = "the Microsoft core fonts EULA was not accepted: nothing was downloaded";
/// Record written next to the fonts when the user accepted the EULA.
const MSFONTS_ACCEPTED: &str = "EULA-ACCEPTED.json";
/// Liberation 2.1.5 TTF release (the compile image's Debian `fonts-liberation2` 1:2.1.5-1: same 12
/// files, same sizes).
pub const LIBERATION_URL: &str = "https://github.com/liberationfonts/liberation-fonts/files/7261482/liberation-fonts-ttf-2.1.5.tar.gz";
pub const LIBERATION_SHA256: &str = "7191c669bf38899f73a2094ed00f7b800553364f90e2637010a69c0e268f25d0";
/// fontspec.cfg of an image built without the MS fonts: Arial/Times New Roman/Courier New →
/// Liberation (installed into TEXMFHOME, which shadows fontspec's own cfg).
pub const FONTSPEC_ALIASES_CFG: &str = include_str!("../../../compiler/rootfs/fonts/fontspec.cfg");
const FONTSPEC_CFG_REL: &str = "texmf-home/tex/latex/fontspec/fontspec.cfg";
/// URW base35 (the compile image's Debian `fonts-urw-base35` 20200910-7: its 105 otf/t1/afm files
/// are byte-identical to this upstream release).
pub const URW_URL: &str = "https://github.com/ArtifexSoftware/urw-base35-fonts/archive/refs/tags/20200910.tar.gz";
pub const URW_SHA256: &str = "e0d9b7f11885fdfdc4987f06b2aa0565ad2a4af52b22e5ebf79e1a98abd0ae2f";
/// LuaTeX (luaotfload) must not pick macOS's own copies (e.g. /System/Library/Fonts/Supplemental/
/// Arial.ttf) over the bundled ones: the image sees only TeX Live + /usr/share/fonts.
const LUAOTFLOAD_BLACKLIST: &str = "% Cloudleaf desktop: parity with the compile image -- no macOS system fonts\n/System/Library/Fonts\n/Library/Fonts\n/Network/Library/Fonts\n";
const MARKER: &str = ".installed";
const DOWNLOAD_THREADS: usize = 8;

// ------------------------------------------------------------------------------------------ types

/// State of the optional Microsoft core fonts (for the UI).
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MsFontsStatus {
    /// Arial & co. are in the install.
    pub installed: bool,
    /// When the user accepted the EULA (RFC 3339), if they did. `installed && accepted_at == None`
    /// = fonts left by an older Cloudleaf that installed them without asking: ask, or remove them.
    pub accepted_at: Option<String>,
    /// Arial/Times New Roman/Courier New currently resolve to Liberation (fontspec.cfg present).
    pub liberation_aliases: bool,
    pub eula_url: &'static str,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum TlStatus {
    NotInstalled,
    Partial { reason: String },
    Installed { version: String },
}

#[derive(Debug, Clone)]
pub enum TlSource {
    /// Product path: everything from the TL2025 historic archive.
    Download { mirror: String },
    /// Dev path: trees + fonts from the local compile image, macOS binaries from [`DEFAULT_MIRROR`].
    DockerImage { docker: PathBuf, image: String },
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TlProgress {
    /// tlpdb | download | image | extract | fonts | configure | formats | fonts-cache | done
    pub phase: String,
    pub done: u64,
    pub total: u64,
    pub item: String,
}

fn prog(p: &(dyn Fn(TlProgress) + Sync), phase: &str, done: u64, total: u64, item: &str) {
    p(TlProgress { phase: phase.into(), done, total, item: item.into() })
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct TlPkg {
    pub revision: u64,
    pub relocated: bool,
    pub container_size: u64,
    pub container_sha512: String,
    pub binfile_archs: Vec<String>,
}

/// Parses the fields we need from a `texlive.tlpdb`.
pub fn parse_tlpdb(text: &str) -> BTreeMap<String, TlPkg> {
    let mut out = BTreeMap::new();
    let mut cur: Option<(String, TlPkg)> = None;
    for line in text.lines() {
        if let Some(name) = line.strip_prefix("name ") {
            if let Some((n, p)) = cur.take() {
                out.insert(n, p);
            }
            cur = Some((name.trim().to_string(), TlPkg::default()));
            continue;
        }
        let Some((_, p)) = cur.as_mut() else { continue };
        if let Some(v) = line.strip_prefix("revision ") {
            p.revision = v.trim().parse().unwrap_or(0);
        } else if line.trim() == "relocated 1" {
            p.relocated = true;
        } else if let Some(v) = line.strip_prefix("containersize ") {
            p.container_size = v.trim().parse().unwrap_or(0);
        } else if let Some(v) = line.strip_prefix("containerchecksum ") {
            p.container_sha512 = v.trim().to_string();
        } else if let Some(v) = line.strip_prefix("binfiles ") {
            if let Some(a) = v.split_whitespace().find_map(|kv| kv.strip_prefix("arch=")) {
                p.binfile_archs.push(a.to_string());
            }
        }
    }
    if let Some((n, p)) = cur {
        out.insert(n, p);
    }
    out
}

/// Packages of the compile image (parity list).
pub fn image_packages() -> Vec<&'static str> {
    PACKAGES.lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with('#')).collect()
}

/// (download bytes, disk bytes) for a full [`TlSource::Download`] install — show before starting.
pub fn estimated_bytes() -> (u64, u64) {
    // runfiles 1 486 MB + universal-darwin binaries 247 MB + fonts 9 MB (from the pinned tlpdb);
    // installed: texmf-dist 4.1 GB, binaries ~0.6 GB, texmf-var (formats, maps, caches) ~0.3 GB
    (1_745_000_000, 5_000_000_000)
}

// ------------------------------------------------------------------------------------------ hashing

pub fn sha512_file(path: &Path) -> std::io::Result<String> {
    hash_file::<Sha512>(path)
}
pub fn sha256_file(path: &Path) -> std::io::Result<String> {
    hash_file::<Sha256>(path)
}
fn hash_file<D: Digest>(path: &Path) -> std::io::Result<String> {
    let mut f = fs::File::open(path)?;
    let mut h = D::new();
    let mut buf = vec![0u8; 1 << 16];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(hex::encode(h.finalize()))
}

#[derive(Clone, Copy)]
pub enum Expect<'a> {
    Sha512(&'a str),
    Sha256(&'a str),
}
impl Expect<'_> {
    fn ok(&self, path: &Path) -> bool {
        match self {
            Expect::Sha512(h) => sha512_file(path).map(|x| x.eq_ignore_ascii_case(h)).unwrap_or(false),
            Expect::Sha256(h) => sha256_file(path).map(|x| x.eq_ignore_ascii_case(h)).unwrap_or(false),
        }
    }
}

fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new().timeout_connect(Duration::from_secs(20)).timeout_read(Duration::from_secs(60)).redirects(8).user_agent("cloudleaf-desktop-texlive").build()
}

/// Downloads `url` to `dest` unless `dest` already verifies. Resumes a previous partial download
/// (`dest.part`) with an HTTP Range request; `on_bytes` gets each newly received chunk size.
pub fn fetch_verified(agent: &ureq::Agent, url: &str, dest: &Path, expect: Expect, on_bytes: &dyn Fn(u64)) -> Result<(), String> {
    if dest.exists() && expect.ok(dest) {
        return Ok(());
    }
    if let Some(d) = dest.parent() {
        fs::create_dir_all(d).map_err(|e| e.to_string())?;
    }
    let part = PathBuf::from(format!("{}.part", dest.display()));
    let mut last_err = String::new();
    for _attempt in 0..4 {
        let have = fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
        let mut req = agent.get(url);
        if have > 0 {
            req = req.set("Range", &format!("bytes={have}-"));
        }
        let resp = match req.call() {
            Ok(r) => r,
            Err(ureq::Error::Status(416, _)) => {
                // range starts at/after the end: the .part is complete (or garbage) — check it below
                if expect.ok(&part) {
                    fs::rename(&part, dest).map_err(|e| e.to_string())?;
                    return Ok(());
                }
                let _ = fs::remove_file(&part);
                last_err = format!("{url}: bad partial download, restarting");
                continue;
            }
            Err(e) => {
                last_err = format!("{url}: {e}");
                std::thread::sleep(Duration::from_secs(2));
                continue;
            }
        };
        let append = have > 0 && resp.status() == 206;
        if have > 0 && !append {
            on_bytes(0); // server ignored the range: start over
        }
        let mut f = fs::OpenOptions::new().create(true).write(true).append(append).truncate(!append).open(&part).map_err(|e| e.to_string())?;
        let mut r = resp.into_reader();
        let mut buf = vec![0u8; 1 << 16];
        let res: std::io::Result<()> = (|| loop {
            let n = r.read(&mut buf)?;
            if n == 0 {
                return Ok(());
            }
            f.write_all(&buf[..n])?;
            on_bytes(n as u64);
        })();
        drop(f);
        if let Err(e) = res {
            last_err = format!("{url}: {e}"); // keep the .part: the next attempt resumes it
            std::thread::sleep(Duration::from_secs(2));
            continue;
        }
        if expect.ok(&part) {
            fs::rename(&part, dest).map_err(|e| e.to_string())?;
            return Ok(());
        }
        let _ = fs::remove_file(&part);
        last_err = format!("{url}: checksum mismatch");
    }
    Err(last_err)
}

// ------------------------------------------------------------------------------------------ install

pub struct TexLive {
    /// `<data_dir>/texlive-2025`
    pub root: PathBuf,
}

#[derive(serde::Serialize, serde::Deserialize)]
struct Marker {
    version: String,
    packages: usize,
    source: String,
    installed_at: String,
}

struct Job {
    name: String,
    url: String,
    file: PathBuf,
    sha512: String,
    size: u64,
    /// extract into texmf-dist instead of the root (relocatable container)
    relocated: bool,
}

impl TexLive {
    pub fn new(data_dir: &Path) -> TexLive {
        TexLive { root: data_dir.join(format!("texlive-{TL_YEAR}")) }
    }
    pub fn bin_dir(&self) -> PathBuf {
        self.root.join("bin").join(ARCH)
    }
    pub fn latexmk(&self) -> PathBuf {
        self.bin_dir().join("latexmk")
    }
    /// OSFONTDIR: `liberation2/`, `urw-base35/{opentype,type1}/` and (opt-in) `msttcorefonts/`, as
    /// /usr/share/fonts in the image.
    pub fn fonts_dir(&self) -> PathBuf {
        self.root.join("fonts")
    }
    fn dl_dir(&self) -> PathBuf {
        self.root.join(".download")
    }

    pub fn status(&self) -> TlStatus {
        if !self.root.exists() {
            return TlStatus::NotInstalled;
        }
        let marker: Option<Marker> = fs::read(self.root.join(MARKER)).ok().and_then(|b| serde_json::from_slice(&b).ok());
        match marker {
            None => TlStatus::Partial { reason: "installation not finished".into() },
            Some(_) if !self.latexmk().exists() || !self.bin_dir().join("pdftex").exists() => TlStatus::Partial { reason: "TeX binaries are missing".into() },
            Some(_) if !self.root.join("texmf-var/web2c/pdftex/pdflatex.fmt").exists() => TlStatus::Partial { reason: "format files are missing".into() },
            Some(m) => {
                // installs made before shell_escape = p: patch them in place (cheap, idempotent)
                if let Err(e) = self.harden() {
                    return TlStatus::Partial { reason: format!("could not restrict shell escape in texmf.cnf: {e}") };
                }
                TlStatus::Installed { version: m.version }
            }
        }
    }

    /// Ensure the root `texmf.cnf` sets `shell_escape` to `p` (never `t`). Returns whether it changed.
    pub fn harden(&self) -> Result<bool, String> {
        let p = self.root.join("texmf.cnf");
        let cur = match fs::read_to_string(&p) {
            Ok(s) => s,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
            Err(e) => return Err(e.to_string()),
        };
        match harden_texmf_cnf(&cur) {
            None => Ok(false),
            Some(new) => {
                let tmp = p.with_extension("cnf.tmp");
                fs::write(&tmp, new).map_err(|e| e.to_string())?;
                fs::rename(&tmp, &p).map_err(|e| e.to_string())?;
                Ok(true)
            }
        }
    }

    /// Environment for every TeX process (use with `Command::env_clear()`): only this install, the
    /// image's latexmk rc, the bundled fonts, caches inside the install, nothing from the
    /// user's ~/Library/texmf, ~/.latexmkrc or a MacTeX install.
    pub fn env(&self) -> Vec<(String, String)> {
        let r = |p: &str| self.root.join(p).display().to_string();
        vec![
            // /opt/homebrew/bin last: ghostscript (epstopdf/eps figures) and pygmentize (minted) — the
            // image ships both; our TeX binaries come first so they always win.
            ("PATH".into(), format!("{}:/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin", self.bin_dir().display())),
            ("HOME".into(), r("home")),
            ("TEXMFHOME".into(), r("texmf-home")),
            ("TEXMFVAR".into(), r("texmf-user-var")),
            ("TEXMFCONFIG".into(), r("texmf-user-config")),
            ("OSFONTDIR".into(), self.fonts_dir().display().to_string()),
            ("LATEXMKRCSYS".into(), r("latexmk/LatexMk")),
            ("LANG".into(), "en_US.UTF-8".into()),
            ("LC_ALL".into(), "en_US.UTF-8".into()),
            ("TMPDIR".into(), std::env::temp_dir().display().to_string()),
        ]
    }

    fn run(&self, prog_name: &str, args: &[&str], log: &Path) -> Result<(), String> {
        let logf = fs::OpenOptions::new().create(true).append(true).open(log).map_err(|e| e.to_string())?;
        let st = Command::new(self.bin_dir().join(prog_name))
            .args(args)
            .env_clear()
            .envs(self.env())
            .current_dir(&self.root)
            .stdin(Stdio::null())
            .stdout(logf.try_clone().map_err(|e| e.to_string())?)
            .stderr(logf)
            .status()
            .map_err(|e| format!("{prog_name}: {e}"))?;
        if st.success() {
            Ok(())
        } else {
            Err(format!("{prog_name} {} failed (see {})", args.join(" "), log.display()))
        }
    }

    /// Installs (or finishes/repairs) TeX Live. Safe to call again after an interruption: verified
    /// downloads and extracted packages are skipped.
    pub fn install(&self, source: TlSource, progress: &(dyn Fn(TlProgress) + Sync)) -> Result<(), String> {
        fs::create_dir_all(self.dl_dir()).map_err(|e| e.to_string())?;
        let _ = fs::remove_file(self.root.join(MARKER));
        let (mirror, from_image) = match &source {
            TlSource::Download { mirror } => (mirror.trim_end_matches('/').to_string(), None),
            TlSource::DockerImage { docker, image } => (DEFAULT_MIRROR.to_string(), Some((docker.clone(), image.clone()))),
        };
        let agent = agent();
        // 1. the pinned package database
        prog(progress, "tlpdb", 0, 1, "texlive.tlpdb");
        let tlpdb = self.dl_dir().join("texlive.tlpdb");
        fetch_verified(&agent, &format!("{mirror}/{TLPDB_REL}"), &tlpdb, Expect::Sha256(TLPDB_SHA256), &|_| {})?;
        let db = parse_tlpdb(&fs::read_to_string(&tlpdb).map_err(|e| e.to_string())?);
        let pkgs = image_packages();
        // 2. trees: from the image, or runfiles containers
        let mut jobs = vec![];
        if let Some((docker, image)) = &from_image {
            self.copy_from_image(docker, image, progress)?;
        }
        for name in &pkgs {
            let p = db.get(*name).ok_or_else(|| format!("package {name} is not in the pinned tlpdb"))?;
            if from_image.is_none() && p.container_size > 0 {
                jobs.push(Job {
                    name: name.to_string(),
                    url: format!("{mirror}/archive/{name}.tar.xz"),
                    file: self.dl_dir().join(format!("{name}.tar.xz")),
                    sha512: p.container_sha512.clone(),
                    size: p.container_size,
                    relocated: p.relocated,
                });
            }
            let bin = format!("{name}.{ARCH}");
            if let Some(b) = db.get(&bin) {
                jobs.push(Job { name: bin.clone(), url: format!("{mirror}/archive/{bin}.tar.xz"), file: self.dl_dir().join(format!("{bin}.tar.xz")), sha512: b.container_sha512.clone(), size: b.container_size, relocated: false });
            }
        }
        self.download_and_extract(&agent, jobs, progress)?;
        // 3. fonts (free ones only: the MS core fonts are a separate, opt-in step), generated
        //    config, latexmk rc
        self.install_liberation(&agent, progress)?;
        self.install_urw(&agent, progress)?;
        if from_image.is_none() {
            for (rel, content) in GENERATED {
                let p = self.root.join(rel);
                fs::create_dir_all(p.parent().unwrap()).map_err(|e| e.to_string())?;
                fs::write(&p, content).map_err(|e| e.to_string())?;
            }
        }
        self.configure(from_image.is_none(), progress)?;
        let m = Marker {
            version: format!("TeX Live {TL_YEAR} (tlnet-final, {} packages)", pkgs.len()),
            packages: pkgs.len(),
            source: match &source {
                TlSource::Download { mirror } => format!("download {mirror}"),
                TlSource::DockerImage { image, .. } => format!("image {image} + {ARCH} binaries"),
            },
            installed_at: chrono::Local::now().to_rfc3339(),
        };
        fs::write(self.root.join(MARKER), serde_json::to_vec_pretty(&m).unwrap()).map_err(|e| e.to_string())?;
        prog(progress, "done", 1, 1, "");
        Ok(())
    }

    /// Downloads, verifies and extracts just `names` (+ their macOS binaries) from `mirror` into this
    /// tree — repair / tests. Does not run the post-install steps.
    pub fn install_packages(&self, mirror: &str, names: &[&str], progress: &(dyn Fn(TlProgress) + Sync)) -> Result<usize, String> {
        fs::create_dir_all(self.dl_dir()).map_err(|e| e.to_string())?;
        let mirror = mirror.trim_end_matches('/');
        let agent = agent();
        let tlpdb = self.dl_dir().join("texlive.tlpdb");
        fetch_verified(&agent, &format!("{mirror}/{TLPDB_REL}"), &tlpdb, Expect::Sha256(TLPDB_SHA256), &|_| {})?;
        let db = parse_tlpdb(&fs::read_to_string(&tlpdb).map_err(|e| e.to_string())?);
        let mut jobs = vec![];
        for name in names {
            for n in [name.to_string(), format!("{name}.{ARCH}")] {
                if let Some(p) = db.get(&n).filter(|p| p.container_size > 0) {
                    jobs.push(Job { url: format!("{mirror}/archive/{n}.tar.xz"), file: self.dl_dir().join(format!("{n}.tar.xz")), sha512: p.container_sha512.clone(), size: p.container_size, relocated: p.relocated, name: n });
                } else if n == *name {
                    return Err(format!("package {name} is not in the pinned tlpdb"));
                }
            }
        }
        let n = jobs.len();
        self.download_and_extract(&agent, jobs, progress)?;
        Ok(n)
    }

    /// (Re)installs the free fonts (Liberation, URW base35) and the matching fontspec aliases.
    pub fn install_fonts(&self, progress: &(dyn Fn(TlProgress) + Sync)) -> Result<(), String> {
        fs::create_dir_all(self.dl_dir()).map_err(|e| e.to_string())?;
        let a = agent();
        self.install_liberation(&a, progress)?;
        self.install_urw(&a, progress)?;
        self.write_font_aliases()
    }

    fn msfonts_dir(&self) -> PathBuf {
        self.fonts_dir().join("msttcorefonts")
    }

    pub fn ms_fonts_status(&self) -> MsFontsStatus {
        let dir = self.msfonts_dir();
        let accepted_at = fs::read(dir.join(MSFONTS_ACCEPTED))
            .ok()
            .and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok())
            .and_then(|v| v.get("acceptedAt").and_then(|a| a.as_str()).map(String::from));
        MsFontsStatus {
            installed: dir.join("arial.ttf").exists() || dir.join("Arial.TTF").exists(),
            accepted_at,
            liberation_aliases: self.root.join(FONTSPEC_CFG_REL).exists(),
            eula_url: MSFONTS_EULA_URL,
        }
    }

    /// Opt-in: downloads Microsoft's original core-fonts installers (pinned sha256s) and extracts the
    /// TrueType files into this install only. `accepted` must be the user's explicit acceptance of the
    /// EULA ([`MSFONTS_EULA_URL`], [`MSFONTS_EULA_SUMMARY`]); without it nothing is downloaded and
    /// [`MSFONTS_NOT_ACCEPTED`] is returned. Afterwards Arial & co. are the real fonts (the
    /// Liberation aliases are removed) — like an image built with `INCLUDE_MS_FONTS=1`.
    pub fn install_ms_fonts(&self, accepted: bool, progress: &(dyn Fn(TlProgress) + Sync)) -> Result<(), String> {
        self.install_ms_fonts_from(accepted, MSFONTS_URL, MSFONTS, progress)
    }

    fn install_ms_fonts_from(&self, accepted: bool, base_url: &str, files: &[(&str, &str)], progress: &(dyn Fn(TlProgress) + Sync)) -> Result<(), String> {
        if !accepted {
            return Err(MSFONTS_NOT_ACCEPTED.into());
        }
        fs::create_dir_all(self.dl_dir()).map_err(|e| e.to_string())?;
        let out = self.msfonts_dir();
        fs::create_dir_all(&out).map_err(|e| e.to_string())?;
        let record = serde_json::json!({ "acceptedAt": chrono::Local::now().to_rfc3339(), "eula": MSFONTS_EULA_URL });
        fs::write(out.join(MSFONTS_ACCEPTED), serde_json::to_vec_pretty(&record).unwrap()).map_err(|e| e.to_string())?;
        let res = self.fetch_msfonts(&agent(), base_url, files, progress);
        if let Err(e) = res {
            let _ = fs::remove_dir_all(&out); // all or nothing
            return Err(e);
        }
        self.write_font_aliases()?;
        self.refresh_font_cache()
    }

    /// Removes the Microsoft core fonts again (and with them the EULA record); Arial & co. go back to
    /// the Liberation aliases.
    pub fn remove_ms_fonts(&self) -> Result<(), String> {
        let dir = self.msfonts_dir();
        if dir.exists() {
            fs::remove_dir_all(&dir).map_err(|e| e.to_string())?;
        }
        self.write_font_aliases()?;
        self.refresh_font_cache()
    }

    /// fontspec.cfg with the Liberation aliases while the MS core fonts are absent; fontspec's own
    /// cfg (no aliases) once they are installed.
    pub fn write_font_aliases(&self) -> Result<(), String> {
        let cfg = self.root.join(FONTSPEC_CFG_REL);
        if self.ms_fonts_status().installed {
            if cfg.exists() {
                fs::remove_file(&cfg).map_err(|e| e.to_string())?;
            }
        } else {
            fs::create_dir_all(cfg.parent().unwrap()).map_err(|e| e.to_string())?;
            fs::write(&cfg, FONTSPEC_ALIASES_CFG).map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    /// After fonts were added/removed in an installed TeX Live: luaotfload's name database.
    fn refresh_font_cache(&self) -> Result<(), String> {
        if !self.bin_dir().join("luaotfload-tool").exists() {
            return Ok(()); // not installed yet: `configure` builds the cache
        }
        self.run("luaotfload-tool", &["-u", "--force"], &self.root.join("install.log"))
    }

    fn download_and_extract(&self, agent: &ureq::Agent, jobs: Vec<Job>, progress: &(dyn Fn(TlProgress) + Sync)) -> Result<(), String> {
        let done_list = self.dl_dir().join("extracted.txt");
        let extracted: HashSet<String> = fs::read_to_string(&done_list).unwrap_or_default().lines().map(String::from).collect();
        let jobs: Vec<Job> = jobs.into_iter().filter(|j| !extracted.contains(&j.name)).collect();
        let total: u64 = jobs.iter().map(|j| j.size).sum();
        let bytes = AtomicU64::new(0);
        let next = AtomicUsize::new(0);
        let errors = Mutex::new(Vec::<String>::new());
        let ready = Mutex::new(Vec::<usize>::new());
        prog(progress, "download", 0, total, "");
        std::thread::scope(|s| {
            for _ in 0..DOWNLOAD_THREADS {
                s.spawn(|| loop {
                    let i = next.fetch_add(1, Ordering::SeqCst);
                    let Some(j) = jobs.get(i) else { break };
                    if !errors.lock().unwrap().is_empty() {
                        break;
                    }
                    let before = bytes.load(Ordering::SeqCst);
                    let r = fetch_verified(agent, &j.url, &j.file, Expect::Sha512(&j.sha512), &|n| {
                        let b = bytes.fetch_add(n, Ordering::SeqCst) + n;
                        prog(progress, "download", b.min(total), total, &j.name);
                    });
                    match r {
                        Ok(()) => {
                            // account for already-complete files (and resumed parts) exactly once
                            let got = bytes.load(Ordering::SeqCst) - before;
                            if got < j.size {
                                bytes.fetch_add(j.size - got, Ordering::SeqCst);
                            }
                            ready.lock().unwrap().push(i);
                        }
                        Err(e) => errors.lock().unwrap().push(e),
                    }
                });
            }
        });
        if let Some(e) = errors.into_inner().unwrap().into_iter().next() {
            return Err(format!("download failed: {e} (run the installer again to resume)"));
        }
        let mut done_f = fs::OpenOptions::new().create(true).append(true).open(&done_list).map_err(|e| e.to_string())?;
        let n = jobs.len() as u64;
        for (k, j) in jobs.iter().enumerate() {
            prog(progress, "extract", k as u64, n, &j.name);
            let dest = if j.relocated { self.root.join("texmf-dist") } else { self.root.clone() };
            fs::create_dir_all(&dest).map_err(|e| e.to_string())?;
            let st = Command::new("/usr/bin/tar").arg("-xJf").arg(&j.file).arg("-C").arg(&dest).stderr(Stdio::piped()).output().map_err(|e| e.to_string())?;
            if !st.status.success() {
                return Err(format!("extracting {}: {}", j.name, String::from_utf8_lossy(&st.stderr)));
            }
            writeln!(done_f, "{}", j.name).map_err(|e| e.to_string())?;
            let _ = fs::remove_file(&j.file); // keep disk use at ~1x
        }
        Ok(())
    }

    /// Dev path: texmf trees, tlpkg and texmf.cnf straight out of the compile image. Never its fonts:
    /// the MS core fonts (present only in a private `INCLUDE_MS_FONTS=1` image) are opt-in here too.
    fn copy_from_image(&self, docker: &Path, image: &str, progress: &(dyn Fn(TlProgress) + Sync)) -> Result<(), String> {
        let done = self.dl_dir().join("image-copied");
        if done.exists() {
            return Ok(());
        }
        let d = |args: &[&str]| -> Result<String, String> {
            let o = Command::new(docker).args(args).output().map_err(|e| format!("docker: {e}"))?;
            if !o.status.success() {
                return Err(format!("docker {}: {}", args.join(" "), String::from_utf8_lossy(&o.stderr).trim()));
            }
            Ok(String::from_utf8_lossy(&o.stdout).trim().to_string())
        };
        let id = d(&["create", "--platform", "linux/amd64", image])?;
        let res = (|| {
            let base = format!("/usr/local/texlive/{TL_YEAR}");
            let items = ["texmf-dist", "texmf-var", "texmf-config", "tlpkg", "texmf.cnf", "texmfcnf.lua"];
            for (k, item) in items.iter().enumerate() {
                prog(progress, "image", k as u64, items.len() as u64, item);
                let dest = self.root.join(item);
                if dest.is_dir() {
                    fs::remove_dir_all(&dest).map_err(|e| e.to_string())?;
                }
                d(&["cp", "-q", &format!("{id}:{base}/{item}"), &dest.display().to_string()])?;
            }
            // formats and font caches were made by/for the x86_64-linux binaries: rebuilt natively
            for stale in ["texmf-var/web2c", "texmf-var/luatex-cache", "texmf-var/luametatex-cache"] {
                let _ = fs::remove_dir_all(self.root.join(stale));
            }
            Ok::<(), String>(())
        })();
        let _ = d(&["rm", &id]);
        res?;
        fs::write(&done, image).map_err(|e| e.to_string())
    }

    fn install_urw(&self, agent: &ureq::Agent, progress: &(dyn Fn(TlProgress) + Sync)) -> Result<(), String> {
        prog(progress, "fonts", 0, 1, "urw-base35");
        let tgz = self.dl_dir().join("urw-base35-20200910.tar.gz");
        fetch_verified(agent, URW_URL, &tgz, Expect::Sha256(URW_SHA256), &|_| {})?;
        let tmp = self.dl_dir().join("urw");
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).map_err(|e| e.to_string())?;
        let st = Command::new("/usr/bin/tar").arg("-xzf").arg(&tgz).arg("-C").arg(&tmp).status().map_err(|e| e.to_string())?;
        if !st.success() {
            return Err("extracting the URW fonts failed".into());
        }
        let src = tmp.join("urw-base35-fonts-20200910/fonts");
        let base = self.fonts_dir().join("urw-base35");
        let _ = fs::remove_dir_all(&base);
        for sub in ["opentype", "type1"] {
            fs::create_dir_all(base.join(sub)).map_err(|e| e.to_string())?;
        }
        let mut n = 0;
        for e in fs::read_dir(&src).map_err(|e| e.to_string())?.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            let sub = match name.rsplit('.').next() {
                Some("otf") => "opentype",
                Some("t1") | Some("afm") => "type1",
                _ => continue, // like Debian: no .ttf
            };
            fs::rename(e.path(), base.join(sub).join(&name)).map_err(|e| e.to_string())?;
            n += 1;
        }
        let _ = fs::remove_dir_all(&tmp);
        if n != 105 {
            return Err(format!("expected 105 URW font files, got {n}"));
        }
        Ok(())
    }

    fn install_liberation(&self, agent: &ureq::Agent, progress: &(dyn Fn(TlProgress) + Sync)) -> Result<(), String> {
        prog(progress, "fonts", 0, 1, "liberation2");
        let tgz = self.dl_dir().join("liberation-fonts-ttf-2.1.5.tar.gz");
        fetch_verified(agent, LIBERATION_URL, &tgz, Expect::Sha256(LIBERATION_SHA256), &|_| {})?;
        let tmp = self.dl_dir().join("liberation");
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).map_err(|e| e.to_string())?;
        let st = Command::new("/usr/bin/tar").arg("-xzf").arg(&tgz).arg("-C").arg(&tmp).status().map_err(|e| e.to_string())?;
        if !st.success() {
            return Err("extracting the Liberation fonts failed".into());
        }
        let src = tmp.join("liberation-fonts-ttf-2.1.5");
        let out = self.fonts_dir().join("liberation2");
        let _ = fs::remove_dir_all(&out);
        fs::create_dir_all(&out).map_err(|e| e.to_string())?;
        let mut n = 0;
        for e in fs::read_dir(&src).map_err(|e| e.to_string())?.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.ends_with(".ttf") || name == "LICENSE" {
                fs::rename(e.path(), out.join(&name)).map_err(|e| e.to_string())?;
                n += name.ends_with(".ttf") as usize;
            }
        }
        let _ = fs::remove_dir_all(&tmp);
        if n != 12 {
            return Err(format!("expected 12 Liberation fonts, got {n}"));
        }
        Ok(())
    }

    fn fetch_msfonts(&self, agent: &ureq::Agent, base_url: &str, files: &[(&str, &str)], progress: &(dyn Fn(TlProgress) + Sync)) -> Result<(), String> {
        let out = self.msfonts_dir();
        for (k, (file, sha)) in files.iter().enumerate() {
            prog(progress, "fonts", k as u64, files.len() as u64, file);
            let exe = self.dl_dir().join(file);
            fetch_verified(agent, &format!("{base_url}{file}"), &exe, Expect::Sha256(sha), &|_| {})?;
            extract_ttfs_from_exe(&exe, &out)?;
            let _ = fs::remove_file(&exe);
        }
        // normalise to lower case (as Debian's msttcorefonts): the EULA record and status() rely on it
        for e in fs::read_dir(&out).map_err(|e| e.to_string())?.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            let lower = name.to_lowercase();
            if lower != name && lower.ends_with(".ttf") {
                fs::rename(e.path(), out.join(&lower)).map_err(|e| e.to_string())?;
            }
        }
        if !out.join("arial.ttf").exists() {
            return Err("Arial was not found in the core fonts".into());
        }
        prog(progress, "fonts", files.len() as u64, files.len() as u64, "");
        Ok(())
    }

    /// latexmk rc, private dirs, file name databases, maps, formats, luaotfload cache.
    fn configure(&self, maps: bool, progress: &(dyn Fn(TlProgress) + Sync)) -> Result<(), String> {
        let log = self.root.join("install.log");
        prog(progress, "configure", 0, 4, "latexmk");
        fs::create_dir_all(self.root.join("latexmk")).map_err(|e| e.to_string())?;
        fs::write(self.root.join("latexmk/LatexMk"), LATEXMKRC).map_err(|e| e.to_string())?;
        for d in ["home", "texmf-home", "texmf-user-var", "texmf-user-config"] {
            fs::create_dir_all(self.root.join(d)).map_err(|e| e.to_string())?;
        }
        // tex/generic/ is searched for every progname (lualatex, texlua/luaotfload-tool, kpsewhich)
        let _ = fs::remove_dir_all(self.root.join("texmf-home/tex/luatex"));
        let bl = self.root.join("texmf-home/tex/generic/luaotfload/luaotfload-blacklist.cnf");
        fs::create_dir_all(bl.parent().unwrap()).map_err(|e| e.to_string())?;
        fs::write(&bl, LUAOTFLOAD_BLACKLIST).map_err(|e| e.to_string())?;
        // the image's texmf.cnf (Docker-image source) has shell_escape = t: restrict it
        self.harden()?;
        // Liberation aliases for Arial & co. unless the user opted into the MS core fonts
        self.write_font_aliases()?;
        // relocatable containers carry their tlpobj under texmf-dist/tlpkg: not needed at runtime
        let _ = fs::remove_dir_all(self.root.join("texmf-dist/tlpkg"));
        prog(progress, "configure", 1, 4, "mktexlsr");
        self.run("mktexlsr", &[], &log)?;
        if maps {
            prog(progress, "configure", 2, 4, "updmap-sys");
            self.run("updmap-sys", &["--nohash"], &log)?;
            self.run("mktexlsr", &[], &log)?;
        }
        prog(progress, "formats", 3, 4, "fmtutil-sys --all");
        self.run("fmtutil-sys", &["--all"], &log)?;
        prog(progress, "fonts-cache", 4, 4, "luaotfload-tool");
        self.run("luaotfload-tool", &["-u", "--force"], &log)?;
        // parity checks (as the Dockerfile's, except shell escape: restricted or off, never `t`)
        let shell = Command::new(self.bin_dir().join("kpsewhich")).arg("-var-value=shell_escape").env_clear().envs(self.env()).output().map_err(|e| e.to_string())?;
        let value = String::from_utf8_lossy(&shell.stdout).trim().to_string();
        if !shell_escape_value_ok(&value) {
            return Err(format!("shell_escape is {value:?}; the desktop TeX Live must use restricted (p) or no (f) shell escape"));
        }
        let mut names = vec!["Liberation Sans"];
        if self.ms_fonts_status().installed {
            names.push("Arial");
        }
        for name in names {
            let find = Command::new(self.bin_dir().join("luaotfload-tool")).arg(format!("--find={name}")).env_clear().envs(self.env()).output().map_err(|e| e.to_string())?;
            if !String::from_utf8_lossy(&find.stdout).to_lowercase().contains(&self.fonts_dir().display().to_string().to_lowercase()) {
                return Err(format!("luaotfload does not resolve {name} to the bundled fonts: {}", String::from_utf8_lossy(&find.stdout).trim()));
            }
        }
        Ok(())
    }
}

/// Accepted values of kpathsea's `shell_escape` for the desktop install: `p` (restricted list) or
/// `f` (off). Anything else, notably `t` (unrestricted `\write18`), is refused.
pub fn shell_escape_value_ok(v: &str) -> bool {
    matches!(v.trim(), "p" | "f")
}

/// `texmf.cnf` text with every `shell_escape = …` assignment forced to `p` (and one appended if there
/// is none), or `None` when it already is. Other settings are left untouched.
pub fn harden_texmf_cnf(text: &str) -> Option<String> {
    let mut out = String::with_capacity(text.len() + 64);
    let mut found = false;
    let mut changed = false;
    for line in text.split_inclusive('\n') {
        let body = line.trim_end_matches(['\n', '\r']);
        let code = body.split('%').next().unwrap_or("");
        let is_assign = code.split_once('=').map(|(k, _)| {
            let k = k.trim();
            k == "shell_escape" || k.starts_with("shell_escape.") // incl. per-program `shell_escape.pdftex`
        }).unwrap_or(false);
        if is_assign {
            found = true;
            let v = code.split_once('=').map(|(_, v)| v.trim()).unwrap_or("");
            if v != "p" {
                changed = true;
                out.push_str("shell_escape = p\n");
                continue;
            }
        }
        out.push_str(line);
    }
    if !found {
        changed = true;
        if !out.is_empty() && !out.ends_with('\n') {
            out.push('\n');
        }
        out.push_str("% Cloudleaf desktop: restricted shell escape only\nshell_escape = p\n");
    }
    changed.then_some(out)
}

/// The core fonts .exe files are self-extracting cabinets: find the embedded `MSCF` cabinet and keep
/// only the TrueType fonts (as the Dockerfile does: `find -type f ! -iname '*.ttf' -delete`).
pub fn extract_ttfs_from_exe(exe: &Path, out: &Path) -> Result<usize, String> {
    let bytes = fs::read(exe).map_err(|e| e.to_string())?;
    let mut n = 0;
    let mut from = 0;
    while let Some(off) = bytes[from..].windows(4).position(|w| w == b"MSCF").map(|p| p + from) {
        from = off + 4;
        let Ok(mut cab) = cab::Cabinet::new(std::io::Cursor::new(&bytes[off..])) else { continue };
        let names: Vec<String> = cab.folder_entries().flat_map(|f| f.file_entries().map(|e| e.name().to_string()).collect::<Vec<_>>()).collect();
        for name in names {
            if !name.to_lowercase().ends_with(".ttf") || name.contains('/') || name.contains('\\') || name.starts_with('.') {
                continue;
            }
            let mut r = cab.read_file(&name).map_err(|e| format!("{}: {e}", exe.display()))?;
            let mut buf = vec![];
            r.read_to_end(&mut buf).map_err(|e| e.to_string())?;
            fs::write(out.join(&name), buf).map_err(|e| e.to_string())?;
            n += 1;
        }
        if n > 0 {
            break;
        }
    }
    if n == 0 {
        return Err(format!("{}: no fonts found", exe.display()));
    }
    Ok(n)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = "name latexmk
category Package
revision 75540
containersize 340
containerchecksum ab30
binfiles arch=universal-darwin size=1

name hyphen-base
category Package
revision 73151
relocated 1
containersize 33384
containerchecksum 9f3e
runfiles size=50

name latexmk.universal-darwin
category Package
revision 10937
containersize 340
containerchecksum cd12
binfiles arch=universal-darwin size=1
 bin/universal-darwin/latexmk
";

    #[test]
    fn parses_tlpdb() {
        let db = parse_tlpdb(SAMPLE);
        assert_eq!(db.len(), 3);
        let l = &db["latexmk"];
        assert_eq!((l.revision, l.container_size, l.container_sha512.as_str(), l.relocated), (75540, 340, "ab30", false));
        assert_eq!(l.binfile_archs, vec!["universal-darwin"]);
        assert!(db["hyphen-base"].relocated);
        assert_eq!(db["latexmk.universal-darwin"].container_sha512, "cd12");
    }

    #[test]
    fn package_list_is_the_image_list() {
        let p = image_packages();
        assert_eq!(p.len(), 4760);
        assert!(p.contains(&"texlive.infra"), "mktexlsr, TeXLive::* perl modules");
        assert!(p.contains(&"latexmk") && p.contains(&"fontspec") && p.contains(&"xetex"));
    }

    #[test]
    fn sha512_and_sha256() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("x");
        fs::write(&f, b"abc").unwrap();
        assert_eq!(sha256_file(&f).unwrap(), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        assert!(sha512_file(&f).unwrap().starts_with("ddaf35a193617aba"));
        assert!(Expect::Sha256("BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD").ok(&f));
        assert!(!Expect::Sha512("00").ok(&f));
    }

    /// Serves `body` honouring `Range: bytes=N-`; records the ranges asked for.
    fn serve(body: Vec<u8>, honour_range: bool) -> (String, std::sync::Arc<Mutex<Vec<Option<String>>>>) {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let url = format!("http://{}/f", server.server_addr().to_ip().unwrap());
        let seen = std::sync::Arc::new(Mutex::new(vec![]));
        let seen2 = seen.clone();
        std::thread::spawn(move || {
            for req in server.incoming_requests() {
                let range = req.headers().iter().find(|h| h.field.equiv("Range")).map(|h| h.value.to_string());
                seen2.lock().unwrap().push(range.clone());
                let start = range.as_deref().and_then(|r| r.strip_prefix("bytes=")).and_then(|r| r.trim_end_matches('-').parse::<usize>().ok());
                match start.filter(|_| honour_range) {
                    Some(s) if s >= body.len() => {
                        let _ = req.respond(tiny_http::Response::empty(416));
                    }
                    Some(s) => {
                        let _ = req.respond(tiny_http::Response::from_data(body[s..].to_vec()).with_status_code(206));
                    }
                    None => {
                        let _ = req.respond(tiny_http::Response::from_data(body.clone()));
                    }
                }
            }
        });
        (url, seen)
    }

    #[test]
    fn resumes_a_partial_download_and_verifies() {
        let body: Vec<u8> = (0..200_000u32).map(|i| (i % 251) as u8).collect();
        let sha = hex::encode(Sha512::digest(&body));
        let (url, seen) = serve(body.clone(), true);
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("pkg.tar.xz");
        // an interrupted earlier attempt left the first 70 000 bytes
        fs::write(dir.path().join("pkg.tar.xz.part"), &body[..70_000]).unwrap();
        let got = AtomicU64::new(0);
        fetch_verified(&agent(), &url, &dest, Expect::Sha512(&sha), &|n| {
            got.fetch_add(n, Ordering::SeqCst);
        })
        .unwrap();
        assert_eq!(fs::read(&dest).unwrap(), body);
        assert_eq!(got.load(Ordering::SeqCst), 130_000, "only the missing bytes were transferred");
        assert_eq!(seen.lock().unwrap()[0].as_deref(), Some("bytes=70000-"));
        assert!(!dir.path().join("pkg.tar.xz.part").exists());
        // already verified → no request at all
        fetch_verified(&agent(), &url, &dest, Expect::Sha512(&sha), &|_| {}).unwrap();
        assert_eq!(seen.lock().unwrap().len(), 1);
    }

    #[test]
    fn restarts_when_the_server_ignores_ranges_and_rejects_bad_content() {
        let body = b"hello texlive".to_vec();
        let sha = hex::encode(Sha512::digest(&body));
        let (url, _) = serve(body.clone(), false);
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("x");
        fs::write(dir.path().join("x.part"), b"hello").unwrap();
        fetch_verified(&agent(), &url, &dest, Expect::Sha512(&sha), &|_| {}).unwrap();
        assert_eq!(fs::read(&dest).unwrap(), body, "200 instead of 206 → truncated and rewritten");
        let bad = dir.path().join("y");
        let err = fetch_verified(&agent(), &url, &bad, Expect::Sha512("00"), &|_| {}).unwrap_err();
        assert!(err.contains("checksum"), "{err}");
        assert!(!bad.exists() && !dir.path().join("y.part").exists());
    }

    #[test]
    fn complete_part_file_is_accepted_on_416() {
        let body = b"complete".to_vec();
        let sha = hex::encode(Sha512::digest(&body));
        let (url, _) = serve(body.clone(), true);
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("z");
        fs::write(dir.path().join("z.part"), &body).unwrap();
        fetch_verified(&agent(), &url, &dest, Expect::Sha512(&sha), &|_| {}).unwrap();
        assert_eq!(fs::read(&dest).unwrap(), body);
    }

    /// A fake core-fonts "installer": some bytes, then a cabinet holding `Arial.TTF` + a licence.
    fn fake_core_fonts_exe() -> Vec<u8> {
        let mut b = cab::CabinetBuilder::new();
        {
            let f = b.add_folder(cab::CompressionType::MsZip);
            f.add_file("Arial.TTF");
            f.add_file("Licen.TXT");
        }
        let mut w = b.build(std::io::Cursor::new(Vec::new())).unwrap();
        while let Some(mut fw) = w.next_file().unwrap() {
            let data: &[u8] = if fw.file_name() == "Arial.TTF" { b"\0\x01\0\0fake ttf" } else { b"EULA" };
            fw.write_all(data).unwrap();
        }
        let cab = w.finish().unwrap().into_inner();
        let mut exe = b"MZ fake self-extractor ".to_vec();
        exe.extend(cab);
        exe
    }

    #[test]
    fn ms_fonts_are_not_installed_without_accepting_the_eula() {
        let dir = tempfile::tempdir().unwrap();
        let tl = TexLive::new(dir.path());
        // a server that would happily serve the fonts: it must never be asked
        let exe = fake_core_fonts_exe();
        let sha = hex::encode(Sha256::digest(&exe));
        let (url, seen) = serve(exe, true);
        let base = url.trim_end_matches('f').to_string();
        let err = tl.install_ms_fonts_from(false, &base, &[("f", &sha)], &|_| {}).unwrap_err();
        assert_eq!(err, MSFONTS_NOT_ACCEPTED);
        assert!(seen.lock().unwrap().is_empty(), "no download before the EULA is accepted");
        assert!(!tl.fonts_dir().join("msttcorefonts").exists());
        // the public entry point is gated the same way (and would hit the real URL otherwise)
        assert_eq!(tl.install_ms_fonts(false, &|_| {}).unwrap_err(), MSFONTS_NOT_ACCEPTED);
        let st = tl.ms_fonts_status();
        assert!(!st.installed && st.accepted_at.is_none());
        assert_eq!(st.eula_url, MSFONTS_EULA_URL);
    }

    #[test]
    fn accepted_ms_fonts_replace_the_liberation_aliases_and_can_be_removed() {
        let dir = tempfile::tempdir().unwrap();
        let tl = TexLive::new(dir.path());
        // default install state: Liberation aliases, no MS fonts
        tl.write_font_aliases().unwrap();
        let cfg = tl.root.join(FONTSPEC_CFG_REL);
        let text = fs::read_to_string(&cfg).unwrap();
        assert!(text.contains("\\defaultfontfeatures [Arial]") && text.contains("LiberationSans-Regular.ttf"));
        assert!(text.contains("Times~New~Roman") && text.contains("Courier~New"));
        assert!(text.contains("{Ligatures=TeX}"), "repeats fontspec's own cfg, which it shadows");
        assert!(tl.ms_fonts_status().liberation_aliases);

        let exe = fake_core_fonts_exe();
        let sha = hex::encode(Sha256::digest(&exe));
        let (url, seen) = serve(exe, true);
        let base = url.trim_end_matches('f').to_string();
        tl.install_ms_fonts_from(true, &base, &[("f", &sha)], &|_| {}).unwrap();
        assert_eq!(seen.lock().unwrap().len(), 1);
        let ms = tl.fonts_dir().join("msttcorefonts");
        assert!(ms.join("arial.ttf").exists(), "lower-cased like Debian's msttcorefonts");
        assert!(!ms.join("Licen.TXT").exists(), "only TrueType files are kept");
        let st = tl.ms_fonts_status();
        assert!(st.installed && st.accepted_at.is_some() && !st.liberation_aliases);
        assert!(!cfg.exists(), "real Arial wins: no aliases");

        tl.remove_ms_fonts().unwrap();
        let st = tl.ms_fonts_status();
        assert!(!st.installed && st.accepted_at.is_none() && st.liberation_aliases);
        assert!(!ms.exists());
    }

    #[test]
    fn failed_ms_fonts_download_leaves_nothing_behind() {
        let dir = tempfile::tempdir().unwrap();
        let tl = TexLive::new(dir.path());
        let (url, _) = serve(b"not the installer".to_vec(), true);
        let base = url.trim_end_matches('f').to_string();
        let err = tl.install_ms_fonts_from(true, &base, &[("f", "00")], &|_| {}).unwrap_err();
        assert!(err.contains("checksum"), "{err}");
        assert!(!tl.fonts_dir().join("msttcorefonts").exists(), "no fonts, no EULA record");
    }

    #[test]
    fn public_builds_ship_no_ms_fonts() {
        // the Dockerfile default and the desktop install path both leave the MS fonts out
        let df = include_str!("../../../compiler/Dockerfile");
        assert!(df.contains("ARG INCLUDE_MS_FONTS=0"));
        assert!(df.contains("FROM msfonts-${INCLUDE_MS_FONTS} AS msfonts"));
        let src = include_str!("texlive.rs");
        let install = &src[src.find("pub fn install(&self").unwrap()..src.find("pub fn install_packages").unwrap()];
        assert!(!install.contains("ms_fonts") && !install.contains("msfonts"), "install() must not fetch the MS core fonts");
        assert_eq!(FONTSPEC_ALIASES_CFG, include_str!("../../../compiler/rootfs/fonts/fontspec.cfg"));
    }

    #[test]
    fn env_is_self_contained() {
        let tl = TexLive::new(Path::new("/x/Cloudleaf"));
        let env: BTreeMap<_, _> = tl.env().into_iter().collect();
        assert!(env["PATH"].starts_with("/x/Cloudleaf/texlive-2025/bin/universal-darwin:"));
        assert_eq!(env["LATEXMKRCSYS"], "/x/Cloudleaf/texlive-2025/latexmk/LatexMk");
        assert_eq!(env["TEXMFHOME"], "/x/Cloudleaf/texlive-2025/texmf-home");
        assert_eq!(tl.status(), TlStatus::NotInstalled);
    }

    #[test]
    fn shell_escape_is_restricted_never_unrestricted() {
        // the shipped config
        let cnf = GENERATED.iter().find(|(p, _)| *p == "texmf.cnf").unwrap().1;
        assert!(harden_texmf_cnf(cnf).is_none(), "generated texmf.cnf must already set shell_escape = p");
        assert!(!cnf.lines().any(|l| l.split('%').next().unwrap().replace(' ', "") == "shell_escape=t"));
        // the parity check
        assert!(shell_escape_value_ok("p") && shell_escape_value_ok("f\n"));
        assert!(!shell_escape_value_ok("t") && !shell_escape_value_ok("") && !shell_escape_value_ok("1"));
        // patching an old install / the image's texmf.cnf
        let old = "% (Public domain.)\n\n% Cloudleaf\nshell_escape = t\nTEXMFHOME = x\n";
        let new = harden_texmf_cnf(old).unwrap();
        assert_eq!(new, "% (Public domain.)\n\n% Cloudleaf\nshell_escape = p\nTEXMFHOME = x\n");
        assert!(harden_texmf_cnf(&new).is_none());
        let new = harden_texmf_cnf("shell_escape.pdftex=t\nshell_escape_commands = bibtex\n").unwrap();
        assert!(new.starts_with("shell_escape = p\nshell_escape_commands = bibtex\n"));
        let new = harden_texmf_cnf("% shell_escape = t\nfoo = 1").unwrap();
        assert!(new.ends_with("foo = 1\n% Cloudleaf desktop: restricted shell escape only\nshell_escape = p\n"));
        // on disk, as status()/configure() do
        let tmp = std::env::temp_dir().join(format!("cl-tl-harden-{}", std::process::id()));
        let tl = TexLive { root: tmp.clone() };
        fs::create_dir_all(&tmp).unwrap();
        fs::write(tmp.join("texmf.cnf"), old).unwrap();
        assert_eq!(tl.harden(), Ok(true));
        assert_eq!(tl.harden(), Ok(false));
        assert!(fs::read_to_string(tmp.join("texmf.cnf")).unwrap().contains("shell_escape = p"));
        let _ = fs::remove_dir_all(&tmp);
    }
}
