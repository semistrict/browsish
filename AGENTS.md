# Repository Workflow

## Deploy & Land Directly on `main`

- Complete every change end-to-end without waiting to be asked: verify with tests, commit cleanly, push directly to `origin/main` (`HEAD:main`), fast-forward local `main` (when its checkout is clean), then ship it with `scripts/ship.sh` from a checkout of `origin/main` when runtime/Worker/container/client/desktop code changed. Nothing deploys on push (there is no CI deploy).
- `scripts/ship.sh` is the only way to deploy (docs/DEPLOY.md, `--help`): it deploys the three Workers and their images and publishes the notarized macOS app, carrying `browsish`'s settings over from the version its live deployment serves and keeping every secret. Do not deploy with a hand-run `cf deploy`; change the script instead. Its Chrome bundle is the live image's unless `--chrome DIR` gives one built from the shipped commit (`chromium/build_single_binary.sh`), so pass `--chrome` when `chromium/` changed.
- When working in a branch or worktree, rebase onto `origin/main` before committing and pushing so every new worktree starts from the latest deployed state.
- Keep private deployment values (`CLOUDFLARE_ACCOUNT_ID`, custom domains, admin emails, allowed domains, `SHARED_SECRET`, `secrets.json`) in environment variables or gitignored files only; leave tracked config files generic.
