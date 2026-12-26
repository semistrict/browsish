#!/usr/bin/env bash
# Publishes the packed npm packages in a directory: the native browser hosts first, then the CLI
# that depends on them. Safe to repeat after a partial publish.
#
# Usage: apps/cli/scripts/publish-npm.sh <dir>
#
# The "Loopin npm packages" workflow runs this on the packages it has just checked.
set -euo pipefail

dir="$(cd "${1:?Usage: publish-npm.sh <dir>}" && pwd)"

for tarball in "$dir"/semistrict-loopin-host-*.tgz "$dir"/semistrict-loopin-[0-9]*.tgz; do
  spec="$(tar -xzOf "$tarball" package/package.json | jq -r '.name + "@" + .version')"
  if [ -n "$(npm view "$spec" version 2>/dev/null)" ]; then
    echo "$spec is already published"
  else
    npm publish "$tarball" --access public
  fi
done
