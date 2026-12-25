---
name: page-fixture
description: Turn a real web page that renders wrong in browsish (Wasm or native client) into an offline fidelity regression test. Use when asked to make a test from a page or URL, or when a rendering bug was reproduced on a live site.
metadata:
  internal: true
---

A **page fixture** is a frozen copy of a live page in `tests/fidelity/fixtures/`. `crates/browsish-fidelity/tests/fixture_suite.rs` renders every fixture on both the Wasm and the native renderer at DPR 1 and DPR 2 and compares each against Chromium's own rasterization (SSIM gate `MIN_SSIM`). A fixture is the test: there is no per-page test code to write.

## Steps

1. **Freeze the page.** Serve it from a local single binary with a throwaway profile, so no cookies or logged-in content end up in the archive:

   ```sh
   MAIN=$(cd "$(git rev-parse --path-format=absolute --git-common-dir)/.." && pwd)
   BIN=$MAIN/vendor/chromium/src/out/Browsish/browsish
   "$BIN" --listen 127.0.0.1:4791 --start-url "$URL" --user-data-dir "$(mktemp -d)"
   ```

   Worktrees share the main checkout's Chromium build, which is why `$MAIN` is used. `BROWSISH_SINGLE_BINARY` overrides the path for the tests. Once the page has settled, archive it:

   ```sh
   D=tests/fidelity/fixtures/NN_<site>_<symptom>   # next free NN; the symptom names the bug
   mkdir -p "$D" && curl -fsS http://127.0.0.1:4791/api/archive.mhtml -o "$D/page.mhtml"
   ```

   MHTML keeps the DOM, CSS, fonts and images but drops scripts. The fixture shows the page exactly as it was when you archived it.

2. **Build the client from this checkout:** run `pnpm build` in `client/`. The harness refuses a `client/dist` that is older than `client/src`, because a stale bundle measures an old renderer and hides or fakes regressions.

3. **Measure it.** Run each DPR on both backends:

   ```sh
   target/debug/browsish-fidelity --backend both --dpr 2 --single-binary "$BIN" \
     --client-dir client/dist --no-wpt --only NN_ --out-dir /tmp/fixture-NN
   ```

   Look at the triptych PNGs in the out dir (reference | candidate | error heatmap), not just the score. `--help` lists the remaining options. `BROWSISH_DUMP_SCENE=1` prints the native client's layer list, which is the fastest way to see what the scene looks like.

4. **Prove it goes red.** A fixture counts only if it fails when the bug is present:
   - Bug still live: the fixture scores below `MIN_SSIM` on the affected backend or DPR. Fix the bug until it is green.
   - Bug already fixed: temporarily revert the fix and confirm the fixture drops below `MIN_SSIM`. Then restore the fix.

   If the archived page renders correctly even with the bug present, the bug needs state that MHTML can't capture, such as scrolling, hover, animation or input. Write a targeted test instead: a `BvsRenderer` unit test in `crates/browsish-desktop/src/renderer.rs` run at DPR 1 and 2, or an end-to-end repro next to the other `crates/browsish-fidelity/tests/*_repro.rs`. Delete the fixture.

5. **Gate:** `cargo nextest run -p browsish-fidelity --test fixture_suite` passes. The step is done when the suite is green at HEAD and you have watched the new fixture go red with the bug present.

## Why both DPRs and both backends

The desktop client composites at the Retina backing scale (DPR 2) on Metal. The Wasm client runs CanvasKit, and in the harness it uses the CPU raster surface (`sw=1`). Each bug class shows up on only some of these combinations, so a fixture that is checked at only one of them misses the others.
