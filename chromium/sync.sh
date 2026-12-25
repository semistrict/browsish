#!/usr/bin/env bash
set -euo pipefail

# Brings the Chromium checkout to the version pinned in chromium/VERSION: fetches it (shallow, no
# history) when there is none, else moves the existing one, with its DEPS and hooks. Does nothing
# when it is already there. Moving resets Chromium's own files: apply_patch.sh puts Browsish's
# changes back from chromium/patches/, and what was reset is kept in a .patch beside the checkout.
# out/ stays, for an incremental build.
#
# To update Chromium: write the new version to chromium/VERSION, then run this and apply_patch.sh.

# shellcheck source=chromium/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

VERSION="$(<"$ROOT/chromium/VERSION")"

if [ ! -d "$DEPOT/.git" ]; then
  echo "==> Cloning depot_tools into $DEPOT"
  mkdir -p "$CHROOT"
  git clone --depth=1 https://chromium.googlesource.com/chromium/tools/depot_tools.git "$DEPOT"
fi

use_depot_tools

if [ ! -d "$SRC/.git" ]; then
  echo "==> Fetching shallow Chromium source into $CHROOT (~20-25 GB)"
  (cd "$CHROOT" && fetch --nohooks --no-history chromium)
fi

# The last version whose DEPS and hooks were completely synced.
STAMP="$CHROOT/.browsish_version"
if [ -f "$STAMP" ] && [ "$(<"$STAMP")" = "$VERSION" ]; then
  echo "==> Chromium is at $VERSION"
  exit 0
fi

echo "==> Moving Chromium to $VERSION"
if ! git -C "$SRC" diff --quiet HEAD; then
  saved="$CHROOT/reset-$(git -C "$SRC" rev-parse --short HEAD)-$(date +%Y%m%d%H%M%S).patch"
  git -C "$SRC" diff --binary HEAD > "$saved"
  echo "==> Changes to Chromium's files saved in $saved"
fi
git -C "$SRC" fetch --depth=1 --no-tags origin "refs/tags/$VERSION"
git -C "$SRC" checkout --force --detach FETCH_HEAD
(cd "$SRC" && gclient sync --delete_unversioned_trees --no-history --nohooks)

# After the checkout and before the hooks, which need these packages.
if [ "$(uname -s)" = "Linux" ] && [ ! -f "$CHROOT/.deps_done" ] && command -v apt-get >/dev/null 2>&1; then
  echo "==> Installing Linux Chromium build dependencies"
  as_root=()
  if [ "$(id -u)" -ne 0 ]; then as_root=(sudo -n); fi
  if "${as_root[@]}" "$SRC/build/install-build-deps.sh" --no-prompt --no-chromeos-fonts --no-arm --no-nacl; then
    touch "$CHROOT/.deps_done"
  else
    echo "warning: install-build-deps.sh failed (it needs root or passwordless sudo); assuming its packages are installed" >&2
  fi
fi

(cd "$SRC" && gclient runhooks)
printf '%s\n' "$VERSION" > "$STAMP"
echo "==> Chromium is at $VERSION"
