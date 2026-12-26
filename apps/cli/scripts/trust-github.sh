#!/usr/bin/env bash
# Lets this repository's "Loopin npm packages" workflow publish every loopin package on npm, then
# reruns its latest release if that failed. Safe to repeat. Run it in a terminal: npm opens the
# browser for the package owner to sign in and confirm.
#
# Usage: apps/cli/scripts/trust-github.sh
set -euo pipefail

repo="semistrict/browsish"
workflow="loopin-npm.yml"
cli="@semistrict/loopin"

# npm asks for the second factor only when both are a terminal.
[ -t 0 ] && [ -t 1 ] || { echo "Run this in a terminal." >&2; exit 1; }
gh auth status >/dev/null || exit 1
npm whoami >/dev/null 2>&1 || npm login

errors="$(mktemp)"
trap 'rm -f "$errors"' EXIT

# The CLI's optional dependencies are the native browser hosts, one per platform.
hosts="$(npm view "$cli" optionalDependencies --json | jq -er 'keys[]')"
for package in "$cli" $hosts; do
  if ! npm trust github "$package" --repo "$repo" --file "$workflow" --env npm --allow-publish --yes 2>"$errors"; then
    cat "$errors" >&2
    grep -q E409 "$errors" || exit 1
    echo "$package already has a trusted publisher"
  fi
done

read -r run conclusion < <(
  gh run list -R "$repo" --workflow "$workflow" --branch main --event push --limit 1 \
    --json databaseId,conclusion --jq '.[] | "\(.databaseId) \(.conclusion)"'
) || true
if [ "${conclusion:-}" = "failure" ]; then
  gh run rerun "$run" -R "$repo" --failed
  echo "Publishing: https://github.com/$repo/actions/runs/$run"
else
  echo "GitHub can publish the packages. No failed release to rerun."
fi
