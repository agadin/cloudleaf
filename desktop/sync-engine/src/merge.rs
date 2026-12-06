//! Pure three-way merge decisions (no I/O). Side A is authoritative on conflicts.
//!
//! Every synced path has a *base*: the content hash each side had right after the last successful
//! sync of that path. A side "changed" when its current hash differs from its base hash (presence
//! counts: appearing/disappearing is a change). Hashes are compared per side, never across sides,
//! so a side that normalises content (server docs store `\n` newlines) can't cause false changes.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    /// Nothing to do.
    Noop,
    /// Both present with equivalent content but no/old base: just record the base.
    Adopt,
    /// Both gone: drop the base.
    Forget,
    CopyAToB,
    CopyBToA,
    /// A deleted it and B is unchanged since base.
    DeleteOnB,
    /// B deleted it and A is unchanged since base.
    DeleteOnA,
    /// Both changed differently (or both created differently): keep A's version at the path,
    /// move B's version to a conflict copy.
    Conflict,
}

/// `base` = (A hash, B hash) at last sync. `a`/`b` = current hashes (None = absent).
/// `equivalent` = the current A and B contents are the same document (hash equal, or equal after
/// newline normalisation when a side stores docs); only consulted when both are present.
pub fn decide(base: Option<(&str, &str)>, a: Option<&str>, b: Option<&str>, equivalent: bool) -> Decision {
    use Decision::*;
    match base {
        None => match (a, b) {
            (None, None) => Noop,
            (Some(_), None) => CopyAToB,
            (None, Some(_)) => CopyBToA,
            (Some(_), Some(_)) => {
                if equivalent {
                    Adopt
                } else {
                    Conflict
                }
            }
        },
        Some((ba, bb)) => {
            let a_changed = a != Some(ba);
            let b_changed = b != Some(bb);
            match (a_changed, b_changed) {
                (false, false) => Noop,
                // only A changed
                (true, false) => match a {
                    Some(_) => CopyAToB,
                    None => DeleteOnB,
                },
                // only B changed
                (false, true) => match b {
                    Some(_) => CopyBToA,
                    None => DeleteOnA,
                },
                // both changed
                (true, true) => match (a, b) {
                    (None, None) => Forget,
                    // deleted on B, edited on A → A's edit wins (restored on B)
                    (Some(_), None) => CopyAToB,
                    // deleted on A, edited on B → B's edit is not lost (re-created on A)
                    (None, Some(_)) => CopyBToA,
                    (Some(_), Some(_)) => {
                        if equivalent {
                            Adopt
                        } else {
                            Conflict
                        }
                    }
                },
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FolderDecision {
    Noop,
    Adopt,
    Forget,
    CreateOnA,
    CreateOnB,
    /// Removed on B: remove on A too, but only if it is empty once file actions are done.
    RemoveOnAIfEmpty,
    RemoveOnBIfEmpty,
}

pub fn decide_folder(base: bool, a: bool, b: bool) -> FolderDecision {
    use FolderDecision::*;
    match (base, a, b) {
        (false, false, false) => Noop,
        (false, true, true) => Adopt,
        (false, true, false) => CreateOnB,
        (false, false, true) => CreateOnA,
        (true, true, true) => Noop,
        (true, true, false) => RemoveOnAIfEmpty,
        (true, false, true) => RemoveOnBIfEmpty,
        (true, false, false) => Forget,
    }
}

/// Deletion guard: pause (ask the user) when one pass would delete more than `max_abs` files on a
/// side, or more than `max_frac` of the project's synced files (and at least `min_frac_count`).
#[derive(Debug, Clone, Copy)]
pub struct Guard {
    pub max_abs: usize,
    pub max_frac: f64,
    pub min_frac_count: usize,
}
impl Default for Guard {
    fn default() -> Self {
        Guard { max_abs: 20, max_frac: 0.30, min_frac_count: 3 }
    }
}
impl Guard {
    pub fn trips(&self, deletions: usize, synced_files: usize) -> bool {
        if deletions == 0 {
            return false;
        }
        if deletions > self.max_abs {
            return true;
        }
        deletions >= self.min_frac_count && (deletions as f64) > self.max_frac * synced_files as f64
    }
}

/// `dir/name (conflict 2026-12-05 1430).ext`, made unique with ` 2`, ` 3`… via `taken`.
pub fn conflict_path(path: &str, stamp: &str, taken: &dyn Fn(&str) -> bool) -> String {
    let (dir, name) = match path.rfind('/') {
        Some(i) => (&path[..=i], &path[i + 1..]),
        None => ("", path),
    };
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 => (&name[..i], &name[i..]),
        _ => (name, ""),
    };
    let mut n = 1;
    loop {
        let suffix = if n == 1 { String::new() } else { format!(" {n}") };
        let candidate = format!("{dir}{stem} (conflict {stamp}{suffix}){ext}");
        if !taken(&candidate) {
            return candidate;
        }
        n += 1;
    }
}

/// Local-time stamp for conflict names: `YYYY-MM-DD HHMM`.
pub fn conflict_stamp() -> String {
    chrono::Local::now().format("%Y-%m-%d %H%M").to_string()
}

#[cfg(test)]
mod tests {
    use super::Decision::*;
    use super::*;

    const X: &str = "x";
    const Y: &str = "y";
    const Z: &str = "z";

    #[test]
    fn no_base() {
        assert_eq!(decide(None, None, None, false), Noop);
        assert_eq!(decide(None, Some(X), None, false), CopyAToB);
        assert_eq!(decide(None, None, Some(X), false), CopyBToA);
        // first sync into a non-empty folder: same content → adopt, different → conflict copy (never a wipe)
        assert_eq!(decide(None, Some(X), Some(X), true), Adopt);
        assert_eq!(decide(None, Some(X), Some(Y), false), Conflict);
        assert_eq!(decide(None, Some(X), Some(Y), true), Adopt); // e.g. CRLF on disk vs LF doc
    }

    #[test]
    fn unchanged() {
        assert_eq!(decide(Some((X, Y)), Some(X), Some(Y), false), Noop);
    }

    #[test]
    fn one_side_edits() {
        assert_eq!(decide(Some((X, X)), Some(Z), Some(X), false), CopyAToB);
        assert_eq!(decide(Some((X, X)), Some(X), Some(Z), false), CopyBToA);
        // per-side bases: A stores normalised text (x), B raw bytes (y)
        assert_eq!(decide(Some((X, Y)), Some(X), Some(Z), false), CopyBToA);
        assert_eq!(decide(Some((X, Y)), Some(Z), Some(Y), false), CopyAToB);
    }

    #[test]
    fn deletions_only_propagate_onto_unchanged_sides() {
        assert_eq!(decide(Some((X, X)), None, Some(X), false), DeleteOnB);
        assert_eq!(decide(Some((X, X)), Some(X), None, false), DeleteOnA);
        // deleted on one side, edited on the other: the edit wins
        assert_eq!(decide(Some((X, X)), None, Some(Z), false), CopyBToA);
        assert_eq!(decide(Some((X, X)), Some(Z), None, false), CopyAToB);
        assert_eq!(decide(Some((X, X)), None, None, false), Forget);
    }

    #[test]
    fn both_edit() {
        assert_eq!(decide(Some((X, X)), Some(Y), Some(Z), false), Conflict);
        assert_eq!(decide(Some((X, X)), Some(Y), Some(Y), true), Adopt);
        // B reverted to base while A changed → plain copy, not a conflict
        assert_eq!(decide(Some((X, X)), Some(Y), Some(X), false), CopyAToB);
    }

    #[test]
    fn exhaustive_never_loses_a_changed_side() {
        // For every combination, a side that changed (and still exists) is never deleted or overwritten
        // without a conflict copy.
        let vals = [None, Some(X), Some(Y), Some(Z)];
        for base in [None, Some((X, X))] {
            for a in vals {
                for b in vals {
                    let eq = a.is_some() && a == b;
                    let d = decide(base, a, b, eq);
                    let a_changed = base.map_or(a.is_some(), |(ba, _)| a != Some(ba));
                    let b_changed = base.map_or(b.is_some(), |(_, bb)| b != Some(bb));
                    if a_changed && a.is_some() {
                        assert!(!matches!(d, DeleteOnA | CopyBToA), "{base:?} {a:?} {b:?} → {d:?} would lose A");
                    }
                    if b_changed && b.is_some() && !eq {
                        assert!(!matches!(d, DeleteOnB | CopyAToB) || b.is_none(), "{base:?} {a:?} {b:?} → {d:?} would lose B");
                    }
                }
            }
        }
    }

    #[test]
    fn folders() {
        use FolderDecision::*;
        assert_eq!(decide_folder(false, true, false), CreateOnB);
        assert_eq!(decide_folder(false, false, true), CreateOnA);
        assert_eq!(decide_folder(false, true, true), FolderDecision::Adopt);
        assert_eq!(decide_folder(true, true, false), RemoveOnAIfEmpty);
        assert_eq!(decide_folder(true, false, true), RemoveOnBIfEmpty);
        assert_eq!(decide_folder(true, false, false), FolderDecision::Forget);
        assert_eq!(decide_folder(true, true, true), FolderDecision::Noop);
    }

    #[test]
    fn guard() {
        let g = Guard::default();
        assert!(!g.trips(0, 0));
        assert!(!g.trips(1, 2)); // single file in a tiny project
        assert!(!g.trips(2, 3));
        assert!(g.trips(3, 9)); // 33 %
        assert!(!g.trips(3, 10)); // 30 % is allowed
        assert!(g.trips(21, 1000));
        assert!(!g.trips(20, 1000));
        assert!(g.trips(5, 5));
    }

    #[test]
    fn conflict_names() {
        let none = |_: &str| false;
        assert_eq!(conflict_path("main.tex", "2026-12-05 1430", &none), "main (conflict 2026-12-05 1430).tex");
        assert_eq!(conflict_path("ch/a.b.tex", "S", &none), "ch/a.b (conflict S).tex");
        assert_eq!(conflict_path("Makefile", "S", &none), "Makefile (conflict S)");
        assert_eq!(conflict_path(".latexmkrc", "S", &none), ".latexmkrc (conflict S)");
        let taken = |p: &str| p == "x (conflict S).tex";
        assert_eq!(conflict_path("x.tex", "S", &taken), "x (conflict S 2).tex");
        assert_eq!(conflict_stamp().len(), "2026-12-05 1430".len());
    }
}
