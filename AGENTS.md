# Repository Workflow

## Deploy & Land Directly on `main`

- Complete every change end-to-end without waiting to be asked: verify with tests, deploy live when runtime/Worker/container/client code changed, commit cleanly, push directly to `origin/main` (`HEAD:main`), and fast-forward local `main` (when its checkout is clean).
- Before deploying with `cf deploy` in `deploy/cloudflare/`, inspect the live Worker's current bindings and container image via `cf workers versions get latest --worker browsish` so all live environment variables (`BROWSISH_DOMAIN`, `BOUNCER_*`) and secrets (`SHARED_SECRET`) are preserved. Reuse `BROWSISH_IMAGE_REF` with `--containers-rollout none` for Worker-only changes; rebuild and push the container image when container, client, or server code changed.
- When working in a branch or worktree, rebase onto `origin/main` before committing and pushing so every new worktree starts from the latest deployed state.
- Keep private deployment values (`CLOUDFLARE_ACCOUNT_ID`, custom domains, admin emails, allowed domains, `SHARED_SECRET`, `secrets.json`) in environment variables or gitignored files only; leave tracked config files generic.
