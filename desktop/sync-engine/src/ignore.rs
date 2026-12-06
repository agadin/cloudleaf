//! What the folder mirror never syncs: OS/editor junk, cloud-drive placeholders/temp files and LaTeX
//! build outputs. (Server ⇄ server peer sync ignores nothing.)

/// Temp-file prefix used by our own atomic writes (always ignored).
pub const TEMP_PREFIX: &str = ".cloudleaf-tmp-";
/// Marker file in each mirrored project folder (holds the project id; ignored by sync).
pub const MARKER: &str = ".cloudleaf-project";

const BUILD_EXTS: &[&str] = &[
    "aux", "log", "toc", "lof", "lot", "out", "synctex", "fdb_latexmk", "fls", "bbl", "blg", "bcf", "run.xml", "nav",
    "snm", "vrb", "xdv", "dvi", "idx", "ilg", "ind", "glo", "gls", "glg", "ist", "nlo", "nls", "pdfsync", "synctex.gz",
    "synctex(busy)", "brf", "loa", "thm",
];

/// Junk by file/folder name alone.
pub fn is_junk_name(name: &str) -> bool {
    if name.is_empty() {
        return true;
    }
    let lower = name.to_lowercase();
    // macOS
    if name == "Icon\r" || name == ".DS_Store" || name.starts_with("._") || name == ".Trashes" || name == ".fseventsd"
        || name == ".Spotlight-V100" || name == ".TemporaryItems" || name == ".localized"
    {
        return true;
    }
    // dotfiles (incl. .git, .vscode, Google Drive .tmp.drivedownload/.tmp.driveupload, OneDrive .849C… folders,
    // our marker + temp files) — except the one dotfile LaTeX projects use
    if name.starts_with('.') {
        return lower != ".latexmkrc";
    }
    // Office / LibreOffice lock + editor swap/backup files
    if name.starts_with("~$") || name.starts_with(".~lock") || name.starts_with(".#") || name.ends_with('~') {
        return true;
    }
    if lower.ends_with(".swp") || lower.ends_with(".swo") || lower.ends_with(".swx") || lower.ends_with(".tmp")
        || lower.ends_with(".crdownload") || lower.ends_with(".part") || lower.ends_with(".icloud")
    {
        return true;
    }
    // Google Drive conflict-free temp names / OneDrive
    if lower == "desktop.ini" || lower == "thumbs.db" || name == "__MACOSX" {
        return true;
    }
    false
}

/// LaTeX build outputs. `exists(path)` answers whether another path exists (on either side), so
/// `main.pdf` is ignored only next to a `main.tex` (figure PDFs still sync).
pub fn is_build_output(path: &str, exists: &dyn Fn(&str) -> bool) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    let lower = name.to_lowercase();
    for ext in BUILD_EXTS {
        if lower.len() > ext.len() + 1 && lower.ends_with(&format!(".{ext}")) {
            return true;
        }
    }
    if lower.ends_with(".pdf") && lower.len() > 4 {
        let stem = &path[..path.len() - 4];
        for tex in [".tex", ".ltx", ".Rtex", ".Rnw"] {
            if exists(&format!("{stem}{tex}")) {
                return true;
            }
        }
    }
    // latexmk / minted / tikz-externalize output folders
    path.split('/').any(|seg| seg.starts_with("_minted") || seg == "svg-inkscape")
}

/// Full rule for one relative path.
pub fn is_ignored(path: &str, exists: &dyn Fn(&str) -> bool) -> bool {
    path.split('/').any(is_junk_name) || is_build_output(path, exists)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn none(_: &str) -> bool {
        false
    }
    #[test]
    fn junk() {
        for n in [".DS_Store", "._main.tex", "~$report.docx", ".~lock.x.odt#", "main.tex.swp", "main.tex~", ".#main.tex",
            "Icon\r", ".tmp.drivedownload", ".git", ".cloudleaf-tmp-abc", ".cloudleaf-project", "x.tmp", "desktop.ini"]
        {
            assert!(is_junk_name(n), "{n:?} should be junk");
        }
        for n in ["main.tex", ".latexmkrc", "refs.bib", "fig.png", "Icon.png", "notes~draft.txt"] {
            assert!(!is_junk_name(n), "{n:?} should sync");
        }
    }
    #[test]
    fn build_outputs() {
        let has_main = |p: &str| p == "main.tex" || p == "ch/intro.tex";
        assert!(is_ignored("main.aux", &none));
        assert!(is_ignored("main.synctex.gz", &none));
        assert!(is_ignored("main.synctex(busy)", &none));
        assert!(is_ignored("main.pdf", &has_main));
        assert!(is_ignored("ch/intro.pdf", &has_main));
        assert!(!is_ignored("figs/plot.pdf", &has_main));
        assert!(!is_ignored("main.pdf", &none));
        assert!(is_ignored("_minted-main/x.pygtex", &none));
        assert!(is_ignored("sub/.git/config", &none));
        assert!(!is_ignored("chapters/log-analysis.tex", &none));
        assert!(!is_ignored("aux", &none)); // a file literally named "aux"
    }
}
