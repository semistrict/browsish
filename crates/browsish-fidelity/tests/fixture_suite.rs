//! Every page in `tests/fidelity/fixtures/` (HTML files and archived `<name>/page.mhtml`
//! directories) must render close to Chromium's own rasterization on BOTH the Wasm and the
//! native renderer, at DPR 1 and at the DPR 2 every Retina desktop client runs at.
//!
//! Adding a regression test for a page is adding a fixture: see `.claude/skills/page-fixture`.

use std::process::Command;

use browsish_fidelity::testenv::{resolve_single_binary, workspace_root};

/// Healthy renders of every fixture score >= 0.98 on both backends at both DPRs; the
/// whole-page backdrop-blur leak this suite was built around scores <= 0.90.
const MIN_SSIM: &str = "0.97";

fn run_suite(dpr: &str) {
    let Some(single_binary) = resolve_single_binary() else {
        eprintln!("skipping: single-binary browsish not built (set BROWSISH_SINGLE_BINARY)");
        return;
    };
    let root = workspace_root();
    let out_dir = std::env::temp_dir().join(format!(
        "browsish-fixture-suite-dpr{dpr}-{}",
        std::process::id()
    ));
    let status = Command::new(env!("CARGO_BIN_EXE_browsish-fidelity"))
        .arg("--backend")
        .arg("both")
        .arg("--dpr")
        .arg(dpr)
        .arg("--single-binary")
        .arg(&single_binary)
        .arg("--client-dir")
        .arg(root.join("client/dist"))
        .arg("--fixtures-dir")
        .arg(root.join("tests/fidelity/fixtures"))
        .arg("--no-wpt")
        .arg("--min-ssim")
        .arg(MIN_SSIM)
        .arg("--out-dir")
        .arg(&out_dir)
        .status()
        .expect("spawn browsish-fidelity");
    assert!(
        status.success(),
        "fixture suite at DPR {dpr} failed; triptychs and report.json are in {}",
        out_dir.display()
    );
    let _ = std::fs::remove_dir_all(&out_dir);
}

#[test]
fn every_fixture_matches_chromium_on_both_backends_at_dpr1() {
    run_suite("1");
}

#[test]
fn every_fixture_matches_chromium_on_both_backends_at_dpr2() {
    run_suite("2");
}
