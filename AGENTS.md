# Repository Guidance

## Authority & Code Craft

- This codebase lands directly on `main`. You have full authority and high discretion to make broad, sweeping changes.
- Optimize for clean, elegant, classy architecture over minimal diffs: refactor boldly, reshape abstractions, and remove accreted complexity so the codebase gets better with every change instead of settling for the smallest local patch.

## Chromium First

- Fix Chromium problems in Chromium. When a feature or fix belongs in Chromium, change Chromium source (`chromium/patches/`, `chromium/browsish_capture/`), rebuild the bundle (`chromium/build_single_binary.sh --chrome`), and ship it (`scripts/ship.sh --chrome`) rather than working around Chromium from the server, Worker, or client.
- Treat Chromium patching and its build pipeline as a core competency. When anything in building, patching, caching, or bundling Chromium fails or is inefficient, fix what belongs to this repo (`chromium/`, `scripts/`, `.hotbed/steps/`) directly and report external infrastructure or tooling issues to the relevant source (`hotbed issue report` for Hotbed bugs/gaps, or `hotbed board` in the owning project).

## Deploy & Land Directly on `main`

- Complete every change end-to-end without waiting to be asked: verify with tests, commit cleanly, push directly to `origin/main` (`HEAD:main`), fast-forward local `main` (when its checkout is clean), then ship it with `scripts/ship.sh` from a checkout of `origin/main` when Browsish runtime/Worker/container/client/desktop code changed. Browsish itself does not deploy on push; `@loopin/backend` (`apps/backend`, `loopin.semistrict.com`) deploys automatically via GitHub Actions on `main` when Loopin backend files change.
- `scripts/ship.sh` is the only way to deploy Browsish (`docs/DEPLOY.md`, `--help`): it deploys the three Browsish Workers and their images and publishes the notarized Browsish macOS app, carrying `browsish`'s settings over from the version its live deployment serves and keeping every secret. Do not deploy Browsish with a hand-run `cf deploy`; change the script instead. Its Chrome bundle is the live image's unless `--chrome DIR` gives one built from the shipped commit (`chromium/build_single_binary.sh`), so pass `--chrome` when `chromium/` changed.
- Loopin (`packages/*`, `apps/*`, `skills/`, `crates/loopin-host`) lives in the same root PNPM/Cargo workspace (`pnpm-workspace.yaml`, `Cargo.toml`) alongside `client/` and `deploy/cloudflare/`. GitHub Actions publishes the public Chrome extension and the npm CLI + cross-platform desktop browser (`@semistrict/loopin`, `loopin browser`, backed by `crates/loopin-host` platform packages) from `main`, each only when a push raises its version (`docs/LOOPIN.md`). A version bump is a public release, so make one only when a release is wanted.
- When working in a branch or worktree, rebase onto `origin/main` before committing and pushing so every new worktree starts from the latest deployed state.
- Keep private deployment values (`CLOUDFLARE_ACCOUNT_ID`, custom domains, admin emails, allowed domains, `SHARED_SECRET`, `secrets.json`, `apps/extension/.env.cws`) in environment variables or gitignored files only; leave tracked config files generic.
