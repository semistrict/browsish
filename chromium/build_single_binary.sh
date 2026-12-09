#!/usr/bin/env bash
set -euo pipefail

# Builds the single-binary `browsish` executable combining:
#   1. Web client (`client/dist`, embedded directly into `browsish-server`)
#   2. `browsish-server` Rust staticlib (symbols localized to only `browsish_server_main`)
#   3. Patched Chromium `headless_shell` (`//headless:browsish`)
#
# Modes:
#   default       Full static zero-sidecar single binary in `out/BrowsishSingle`
#                 (is_component_build=false, embedded .pak, embedded ICU, embedded V8 snapshot)
#   --chrome      Full Chrome (`//chrome`, `--headless=new`) bundle in `out/BrowsishChrome`
#                 with real Profile, Extensions, chrome://settings, Permissions & Notifications
#   --component   Fast incremental link in `out/Browsish` (component build for quick local testing)
#   --gn-only     Build client + Rust staticlib + run `gn gen`, stop before build
#   --skip-client Reuse existing `client/dist` without running `pnpm build`
#   --no-reapi    Disable Hotbed REAPI v2 (`siso ninja`) even when HOTBED_REAPI_ADDRESS is set

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CHROME_MODE=0
COMPONENT_MODE=0
GN_ONLY=0
SKIP_CLIENT=0
USE_REAPI="${BROWSISH_USE_REAPI:-auto}"

for arg in "$@"; do
  case "$arg" in
    --chrome)      CHROME_MODE=1 ;;
    --component)   COMPONENT_MODE=1 ;;
    --gn-only)     GN_ONLY=1 ;;
    --skip-client) SKIP_CLIENT=1 ;;
    --reapi)       USE_REAPI=1 ;;
    --no-reapi)    USE_REAPI=0 ;;
    -h|--help)
      sed -n '3,19p' "$0"
      exit 0
      ;;
    *)
      echo "unknown argument: $arg" >&2
      exit 1
      ;;
  esac
done

OS="$(uname -s)"
if [ -n "${BROWSISH_JOBS:-}" ]; then
  JOBS="$BROWSISH_JOBS"
elif [ "$OS" = "Linux" ] && command -v nproc >/dev/null 2>&1; then
  JOBS="$(nproc)"
else
  JOBS="6"
fi

resolve_chromium_dir() {
  if [ -n "${BROWSISH_CHROMIUM_DIR:-}" ]; then
    printf '%s\n' "$BROWSISH_CHROMIUM_DIR"
    return
  fi
  if [ -d "$ROOT/vendor/chromium/src" ]; then
    printf '%s\n' "$ROOT/vendor/chromium"
    return
  fi
  local common_git
  if common_git="$(git -C "$ROOT" rev-parse --git-common-dir 2>/dev/null)"; then
    local main_root
    main_root="$(cd "$ROOT" && cd "$common_git/.." && pwd)"
    if [ -d "$main_root/vendor/chromium/src" ]; then
      printf '%s\n' "$main_root/vendor/chromium"
      return
    fi
  fi
  printf '%s\n' "$ROOT/vendor/chromium"
}

resolve_cc_wrapper() {
  if [ "${BROWSISH_CC_WRAPPER:-}" = "none" ]; then
    return
  fi
  if [ -n "${BROWSISH_CC_WRAPPER:-}" ]; then
    printf '%s\n' "$BROWSISH_CC_WRAPPER"
    return
  fi
  if command -v ccache >/dev/null 2>&1; then
    printf 'ccache\n'
  elif command -v sccache >/dev/null 2>&1; then
    printf 'sccache\n'
  fi
}

CHROOT="$(resolve_chromium_dir)"
DEPOT="$CHROOT/depot_tools"
SRC="$CHROOT/src"

if [ "$USE_REAPI" = "auto" ]; then
  if [ "$OS" = "Linux" ] && [ -n "${HOTBED_REAPI_ADDRESS:-}" ] && { [ -x "$DEPOT/siso" ] || command -v siso >/dev/null 2>&1; }; then
    USE_REAPI=1
  else
    USE_REAPI=0
  fi
fi

if [ "$USE_REAPI" = "1" ]; then
  if [ -z "${HOTBED_REAPI_ADDRESS:-}" ]; then
    echo "error: --reapi requested but HOTBED_REAPI_ADDRESS is not set" >&2
    exit 1
  fi
  CC_WRAPPER=""
else
  CC_WRAPPER="$(resolve_cc_wrapper || true)"
fi

if [ ! -d "$SRC/headless" ]; then
  echo "error: Chromium checkout not found at $SRC (run chromium/setup.sh or set BROWSISH_CHROMIUM_DIR)" >&2
  exit 1
fi

if [ "$CHROME_MODE" = "1" ]; then
  if [ "$COMPONENT_MODE" = "1" ]; then
    OUT_DIR="${BROWSISH_OUT_DIR:-out/BrowsishChromeComponent}"
  elif [ "$USE_REAPI" = "1" ]; then
    OUT_DIR="${BROWSISH_OUT_DIR:-out/BrowsishChromeREAPI}"
  else
    OUT_DIR="${BROWSISH_OUT_DIR:-out/BrowsishChrome}"
  fi
elif [ "$COMPONENT_MODE" = "1" ]; then
  OUT_DIR="${BROWSISH_OUT_DIR:-out/Browsish}"
  # If reusing a pre-built component out dir that was compiled without cc_wrapper,
  # don't flip cc_wrapper unexpectedly and trigger a full rebuild unless explicitly requested.
  if [ -z "${BROWSISH_CC_WRAPPER:-}" ] \
    && [ -f "$SRC/$OUT_DIR/args.gn" ] \
    && ! grep -q '^cc_wrapper\s*=' "$SRC/$OUT_DIR/args.gn"; then
    CC_WRAPPER=""
    echo "==> Preserving existing $OUT_DIR build without cc_wrapper (set BROWSISH_CC_WRAPPER=ccache to enable)"
  fi
else
  OUT_DIR="${BROWSISH_OUT_DIR:-out/BrowsishSingle}"
fi

# 1. Build web client assets so build.rs embeds them into libbrowsish_server.a
if [ "$SKIP_CLIENT" = "0" ]; then
  echo "==> Building web client (client/dist)"
  (cd "$ROOT/client" && pnpm_config_pm_on_fail=ignore pnpm install --frozen-lockfile && pnpm_config_pm_on_fail=ignore pnpm build)
elif [ ! -d "$ROOT/client/dist" ]; then
  echo "error: --skip-client passed but $ROOT/client/dist does not exist" >&2
  exit 1
fi

# 2. Build Rust browsish-server staticlib (with sccache if installed)
if [ -z "${RUSTC_WRAPPER:-}" ] && command -v sccache >/dev/null 2>&1; then
  export RUSTC_WRAPPER="sccache"
  echo "==> Rust compiler cache: sccache"
fi

if [ "$OS" = "Darwin" ]; then
  # Match Chromium's macOS minimum deployment target so ld64.lld accepts the localized object.
  export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-13.0}"
fi

echo "==> Building browsish-server release staticlib (-j $JOBS)"
BROWSISH_CLIENT_DIR="$ROOT/client/dist" \
  cargo build --manifest-path "$ROOT/Cargo.toml" -j "$JOBS" --release --lib -p browsish-server

STATICLIB="$ROOT/target/release/libbrowsish_server.a"
if [ ! -f "$STATICLIB" ]; then
  echo "error: expected staticlib at $STATICLIB" >&2
  exit 1
fi

# 3. Localize all symbols except `browsish_server_main` so Rust stdlib & zstd
#    inside libbrowsish_server.a cannot collide with Chromium's own Rust/zstd symbols.
#    Place it outside `out/` so GN treats it as a prebuilt input (not a missing action output).
mkdir -p "$SRC/$OUT_DIR"
LOCALIZED_OBJ="$SRC/headless/browsish_server_localized.o"

echo "==> Localizing Rust staticlib symbols -> $LOCALIZED_OBJ"
if [ "$OS" = "Darwin" ]; then
  clang -r -nostdlib \
    -mmacos-version-min="${MACOSX_DEPLOYMENT_TARGET}" \
    -Wl,-exported_symbol,_browsish_server_main \
    -Wl,-exported_symbol,_browsish_inproc_start \
    -Wl,-exported_symbol,_browsish_inproc_on_bvs_envelope \
    -Wl,-exported_symbol,_browsish_inproc_on_cdp_message \
    -Wl,-exported_symbol,_browsish_inproc_on_tab_closed \
    -Wl,-exported_symbol,_browsish_inproc_on_host_event \
    -Wl,-force_load,"$STATICLIB" \
    -o "$LOCALIZED_OBJ"
elif [ "$OS" = "Linux" ]; then
  MERGED_OBJ="$SRC/headless/browsish_server_merged.o"
  LD_BIN="$SRC/third_party/llvm-build/Release+Asserts/bin/ld.lld"
  if [ ! -x "$LD_BIN" ]; then
    LD_BIN="$(command -v ld.lld || command -v ld)"
  fi
  OBJCOPY="$SRC/third_party/llvm-build/Release+Asserts/bin/llvm-objcopy"
  if [ ! -x "$OBJCOPY" ]; then
    OBJCOPY="$(command -v llvm-objcopy || command -v objcopy)"
  fi
  "$LD_BIN" -r --whole-archive "$STATICLIB" -o "$MERGED_OBJ"
  "$OBJCOPY" \
    --keep-global-symbol=browsish_server_main \
    --keep-global-symbol=browsish_inproc_start \
    --keep-global-symbol=browsish_inproc_on_bvs_envelope \
    --keep-global-symbol=browsish_inproc_on_cdp_message \
    --keep-global-symbol=browsish_inproc_on_tab_closed \
    --keep-global-symbol=browsish_inproc_on_host_event \
    "$MERGED_OBJ" "$LOCALIZED_OBJ"
  rm -f "$MERGED_OBJ"
else
  echo "error: unsupported OS for symbol localization: $OS" >&2
  exit 1
fi

# 4. Ensure Chromium patches (cc/browsish + headless:browsish target) are applied
BROWSISH_CHROMIUM_DIR="$CHROOT" "$ROOT/chromium/apply_patch.sh"

# 5. Configure GN args & build `//headless:browsish`
export PATH="$DEPOT:$PATH"
export DEPOT_TOOLS_METRICS=0

cd "$SRC"

GN_OBJ_PATH="//headless/browsish_server_localized.o"

{
  cat <<GN
is_debug = false
dcheck_always_on = false
symbol_level = 0
blink_symbol_level = 0
v8_symbol_level = 0
enable_widevine = false
proprietary_codecs = true
ffmpeg_branding = "Chrome"
browsish_server_obj = "$GN_OBJ_PATH"
GN
  if [ "$OS" = "Darwin" ]; then
    echo "angle_enable_metal = false"
  fi
  if [ "$CHROME_MODE" = "1" ]; then
    if [ "$COMPONENT_MODE" = "1" ]; then
      echo "is_component_build = true"
    else
      echo "is_component_build = false"
    fi
  elif [ "$COMPONENT_MODE" = "1" ]; then
    echo "is_component_build = true"
  else
    cat <<'GN'
is_component_build = false
headless_use_embedded_resources = true
headless_enable_commands = false
icu_use_data_file = false
v8_use_external_startup_data = false
GN
  fi
  if [ "$USE_REAPI" = "1" ]; then
    echo "use_remoteexec = true"
  elif [ -n "$CC_WRAPPER" ]; then
    echo "cc_wrapper = \"$CC_WRAPPER\""
    # ccache/sccache cannot cache Chromium's Clang C++ modules (-fmodules) or PCHs.
    echo "use_clang_modules = false"
    echo "enable_precompiled_headers = false"
  fi
} > "$OUT_DIR/args.gn"

if [ "$USE_REAPI" = "1" ]; then
  echo "==> Chromium distributed build: Hotbed REAPI v2 ($HOTBED_REAPI_ADDRESS, instance=${HOTBED_REAPI_INSTANCE:-browsish})"
elif [ "$CC_WRAPPER" = "ccache" ]; then
  export CCACHE_SLOPPINESS="${CCACHE_SLOPPINESS:-time_macros,include_file_mtime,include_file_ctime}"
  export CCACHE_BASEDIR="${CCACHE_BASEDIR:-$SRC}"
  echo "==> Chromium compiler cache: ccache (CCACHE_BASEDIR=$CCACHE_BASEDIR)"
elif [ -n "$CC_WRAPPER" ]; then
  echo "==> Chromium compiler cache: $CC_WRAPPER"
fi

echo "==> Running gn gen $OUT_DIR"
if [ "$CHROME_MODE" = "1" ]; then
  gn gen "$OUT_DIR" --root-target="//chrome" --root-pattern="//chrome"
elif [ "$COMPONENT_MODE" = "1" ]; then
  gn gen "$OUT_DIR"
else
  # Scope GN to //headless:browsish so unrelated test-only targets (e.g. ui/views/examples)
  # don't fail when icu_use_data_file = false, and cut gn gen time by ~4x.
  gn gen "$OUT_DIR" --root-target="//headless:browsish" --root-pattern="//headless:browsish"
fi

if [ "$GN_ONLY" = "1" ]; then
  echo "==> --gn-only requested; stopping before build."
  exit 0
fi

run_chromium_build() {
  local target="$1"
  if [ "$USE_REAPI" = "1" ]; then
    local remote_jobs="${BROWSISH_REMOTE_JOBS:-72}"
    local siso_args=(
      ninja
      -C "$OUT_DIR"
      -reapi_address "$HOTBED_REAPI_ADDRESS"
      -reapi_insecure
      -reapi_instance "${HOTBED_REAPI_INSTANCE:-browsish}"
      -remote_jobs "$remote_jobs"
    )
    if [ "${BROWSISH_STRICT_REMOTE:-0}" = "1" ]; then
      siso_args+=(-strict_remote)
    fi
    echo "==> Building $target via siso + Hotbed REAPI v2 (-remote_jobs $remote_jobs)"
    siso "${siso_args[@]}" "$target"
  else
    echo "==> Building $target with -j $JOBS"
    nice -n 10 autoninja -j "$JOBS" -C "$OUT_DIR" "$target"
  fi
}

if [ "$CHROME_MODE" = "1" ]; then
  run_chromium_build chrome

  if [ "$OS" = "Linux" ]; then
    BUNDLE_DIR="$ROOT/target/release/browsish-chrome"
    rm -rf "$BUNDLE_DIR"
    mkdir -p "$BUNDLE_DIR/locales"
    cp "$SRC/$OUT_DIR/chrome" "$BUNDLE_DIR/chrome"
    ln -sf chrome "$BUNDLE_DIR/browsish"
    for f in \
      chrome_crashpad_handler \
      resources.pak \
      chrome_100_percent.pak \
      chrome_200_percent.pak \
      icudtl.dat \
      v8_context_snapshot.bin \
      snapshot_blob.bin \
      vk_swiftshader_icd.json \
      libEGL.so \
      libGLESv2.so \
      libvk_swiftshader.so \
      libvulkan.so.1; do
      if [ -f "$SRC/$OUT_DIR/$f" ]; then
        cp "$SRC/$OUT_DIR/$f" "$BUNDLE_DIR/$f"
      fi
    done
    if [ -f "$SRC/$OUT_DIR/locales/en-US.pak" ]; then
      cp "$SRC/$OUT_DIR/locales/en-US.pak" "$BUNDLE_DIR/locales/en-US.pak"
    fi
    # Managed Chrome policy every instance runs with (UseBundledPolicy in
    # browsish_chrome_host.cc), e.g. the force-installed extensions.
    cp -R "$ROOT/chromium/policies" "$BUNDLE_DIR/policies"
    # On-demand Chrome DevTools frontend served locally by browsish-server at /devtools/.
    if [ -f "$SRC/$OUT_DIR/gen/third_party/devtools-frontend/src/front_end/devtools_resources.grd" ]; then
      python3 "$ROOT/scripts/extract-devtools-frontend.py" \
        --chromium-out "$SRC/$OUT_DIR" \
        --output "$BUNDLE_DIR/devtools-frontend"
    fi
    echo "==> Staged Linux Chrome runtime bundle at: $BUNDLE_DIR"
    ls -lh "$BUNDLE_DIR"
  elif [ "$OS" = "Darwin" ]; then
    APP_BIN="$SRC/$OUT_DIR/Chromium.app/Contents/MacOS/Chromium"
    echo "==> Built macOS Chrome bundle at: $APP_BIN"
    ln -sf "$APP_BIN" "$ROOT/target/release/browsish-chrome"
    ls -lh "$APP_BIN"
  fi
  exit 0
fi

run_chromium_build browsish

BIN_PATH="$SRC/$OUT_DIR/browsish"
echo "==> Built single-binary browsish at: $BIN_PATH"
if [ "$COMPONENT_MODE" = "0" ]; then
  cp "$BIN_PATH" "$ROOT/target/release/browsish"
  echo "==> Copied standalone binary to: $ROOT/target/release/browsish"
  ls -lh "$ROOT/target/release/browsish"
else
  ls -lh "$BIN_PATH"
fi
