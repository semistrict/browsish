# Repository Workflow

## Git & Landing Changes

- Land completed, verified changes directly on `main` and push `origin/main` before finishing a task.
- When working in a branch or worktree, rebase onto `origin/main`, commit cleanly, push `HEAD:main`, and fast-forward local `main` (when its checkout is clean) so every new worktree starts from the latest deployed state.
- Keep private deployment values (`CLOUDFLARE_ACCOUNT_ID`, custom domains, admin emails, allowed domains, `SHARED_SECRET`, `secrets.json`) in environment variables or gitignored files only; leave tracked config files generic.
