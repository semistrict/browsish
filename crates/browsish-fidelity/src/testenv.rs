//! Locating the artifacts the offline end-to-end fidelity tests need.

use std::path::{Path, PathBuf};
use std::process::Command;

/// Root of this checkout (which may be a git worktree).
pub fn workspace_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(2)
        .expect("crate lives at <root>/crates/<name>")
        .to_path_buf()
}

/// The patched single-binary `browsish` (in-process Chromium + server): `BROWSISH_SINGLE_BINARY`,
/// else the Chromium out dirs of this checkout, else those of the main checkout this worktree
/// belongs to, because worktrees share one Chromium build (as `chromium/build_single_binary.sh`
/// resolves it). `None` means the Chromium-backed tests cannot run here.
pub fn resolve_single_binary() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("BROWSISH_SINGLE_BINARY") {
        let pb = PathBuf::from(p);
        if pb.exists() {
            return Some(pb);
        }
    }
    let root = workspace_root();
    let mut roots = vec![root.clone()];
    if let Some(main) = main_checkout_root(&root)
        && main != root
    {
        roots.push(main);
    }
    roots
        .iter()
        .flat_map(|r| {
            ["Browsish", "BrowsishSingle"]
                .map(|out| r.join("vendor/chromium/src/out").join(out).join("browsish"))
        })
        .find(|p| p.exists())
}

fn main_checkout_root(root: &Path) -> Option<PathBuf> {
    let out = Command::new("git")
        .arg("-C")
        .arg(root)
        .args(["rev-parse", "--path-format=absolute", "--git-common-dir"])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let common = PathBuf::from(String::from_utf8_lossy(&out.stdout).trim());
    common.parent().map(Path::to_path_buf)
}
