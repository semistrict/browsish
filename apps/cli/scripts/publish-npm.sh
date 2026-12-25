#!/usr/bin/env bash
# Publishes the npm packages that a "Loopin npm packages" run on main built and checked: the native
# browser hosts first, then the CLI that depends on them. Safe to repeat after a partial publish.
#
# Usage: apps/cli/scripts/publish-npm.sh <run-id>     (needs `npm login` and `gh auth login`)
set -euo pipefail

run="${1:?Usage: publish-npm.sh <run-id>}"
repo="semistrict/browsish"
workflow="Loopin npm packages"

read -r name conclusion branch sha < <(
  gh run view "$run" -R "$repo" --json workflowName,conclusion,headBranch,headSha \
    --jq '[(.workflowName | gsub(" "; "_")), .conclusion, .headBranch, .headSha] | join(" ")'
)
if [ "$name" != "${workflow// /_}" ] || [ "$conclusion" != "success" ] || [ "$branch" != "main" ]; then
  echo "Run $run is not a successful \"$workflow\" run on main ($name, $conclusion, $branch)." >&2
  exit 1
fi
npm whoami >/dev/null || { echo "Run 'npm login' first." >&2; exit 1; }

dir="$(mktemp -d)"
trap 'rm -rf "$dir"' EXIT
gh run download "$run" -R "$repo" -n loopin-npm -D "$dir"

echo "Publishing the packages built from $sha"
for tarball in "$dir"/semistrict-loopin-host-*.tgz "$dir"/semistrict-loopin-[0-9]*.tgz; do
  spec="$(tar -xzOf "$tarball" package/package.json | jq -r '.name + "@" + .version')"
  if [ -n "$(npm view "$spec" version 2>/dev/null)" ]; then
    echo "$spec is already published"
  else
    npm publish "$tarball" --access public
  fi
done
