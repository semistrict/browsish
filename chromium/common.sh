# Shared by the scripts in chromium/ (sourced, not run): where the Chromium checkout is and which
# compiler wrapper to use. Sets ROOT, CHROOT, DEPOT, SRC and CC_WRAPPER.
# shellcheck shell=bash disable=SC2034

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# BROWSISH_CHROMIUM_DIR, else this checkout's vendor/chromium, else (in a worktree) the main
# checkout's when it holds the source.
resolve_chromium_dir() {
  if [ -n "${BROWSISH_CHROMIUM_DIR:-}" ]; then
    printf '%s\n' "$BROWSISH_CHROMIUM_DIR"
    return
  fi
  if [ ! -d "$ROOT/vendor/chromium/src" ]; then
    local common_git main_root
    if common_git="$(git -C "$ROOT" rev-parse --git-common-dir 2>/dev/null)"; then
      main_root="$(cd "$ROOT" && cd "$common_git/.." && pwd)"
      if [ -d "$main_root/vendor/chromium/src" ]; then
        printf '%s\n' "$main_root/vendor/chromium"
        return
      fi
    fi
  fi
  printf '%s\n' "$ROOT/vendor/chromium"
}

CHROOT="$(resolve_chromium_dir)"
DEPOT="$CHROOT/depot_tools"
SRC="$CHROOT/src"

# No compiler wrapper by default, so that Chromium keeps Clang C++ modules and PCHs enabled (CladeFS
# bases and snapshots already preserve out/ for incremental builds). BROWSISH_CC_WRAPPER=ccache
# opts in.
CC_WRAPPER="${BROWSISH_CC_WRAPPER:-}"
if [ "$CC_WRAPPER" = "none" ]; then CC_WRAPPER=""; fi

# Puts depot_tools (gn, autoninja, gclient, fetch) first on PATH.
use_depot_tools() {
  export PATH="$DEPOT:$PATH"
  export DEPOT_TOOLS_METRICS=0
}
