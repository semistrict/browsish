#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIST_DIR="${ROOT_DIR}/dist"
IOS_SRC="${ROOT_DIR}/ios/Browsish"
HEADER_DIR="${ROOT_DIR}/crates/browsish-ios/include"
APP_NAME="Browsish"
BUNDLE_ID="com.semistrict.browsish.ios"
MIN_IOS="16.4"

MODE="sim"
PROFILE="debug"
RUN_SIM=0
REMOTE_URL=""
INITIAL_URL=""
SHOW_HUD=0

usage() {
  cat <<EOF
Usage: $(basename "$0") [options]

Builds the native iOS Browsish app (Swift/UIKit WKWebView chrome + Rust Skia Metal renderer).

Options:
  --sim              Build for iOS Simulator (arm64, default)
  --device           Build for physical iOS device (arm64)
  --xcframework      Build universal dist/BrowsishIos.xcframework (device + simulator)
  --release          Build Rust & Swift with optimizations
  --run              Install and launch on the booted iOS Simulator (implies --sim)
  --remote URL       Set BROWSISH_REMOTE when launching in Simulator
  --url URL          Set BROWSISH_INITIAL_URL when launching in Simulator
  --hud              Show Metal performance HUD on startup when launching in Simulator
  -h, --help         Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --sim) MODE="sim"; shift ;;
    --device) MODE="device"; shift ;;
    --xcframework) MODE="xcframework"; shift ;;
    --release) PROFILE="release"; shift ;;
    --run) MODE="sim"; RUN_SIM=1; shift ;;
    --remote) REMOTE_URL="$2"; shift 2 ;;
    --url) INITIAL_URL="$2"; shift 2 ;;
    --hud) SHOW_HUD=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

CARGO_FLAGS=()
SWIFT_OPT_FLAGS=("-Onone" "-g")
if [[ "${PROFILE}" == "release" ]]; then
  CARGO_FLAGS+=("--release")
  SWIFT_OPT_FLAGS=("-O")
fi

export IPHONEOS_DEPLOYMENT_TARGET="${MIN_IOS}"
mkdir -p "${DIST_DIR}"

if [[ "${MODE}" == "xcframework" ]]; then
  echo "==> Building Rust browsish-ios (${PROFILE}) for iOS device + simulator..."
  cargo build -p browsish-ios --target aarch64-apple-ios ${CARGO_FLAGS[@]+"${CARGO_FLAGS[@]}"}
  cargo build -p browsish-ios --target aarch64-apple-ios-sim ${CARGO_FLAGS[@]+"${CARGO_FLAGS[@]}"}
  XCFW="${DIST_DIR}/BrowsishIos.xcframework"
  rm -rf "${XCFW}"
  xcodebuild -create-xcframework \
    -library "${ROOT_DIR}/target/aarch64-apple-ios/${PROFILE}/libbrowsish_ios.a" \
    -headers "${HEADER_DIR}" \
    -library "${ROOT_DIR}/target/aarch64-apple-ios-sim/${PROFILE}/libbrowsish_ios.a" \
    -headers "${HEADER_DIR}" \
    -output "${XCFW}"
  echo "==> Created ${XCFW}"
  exit 0
fi

if [[ "${MODE}" == "sim" ]]; then
  RUST_TARGET="aarch64-apple-ios-sim"
  SDK_NAME="iphonesimulator"
  SWIFT_TARGET="arm64-apple-ios${MIN_IOS}-simulator"
  APP_BUNDLE="${DIST_DIR}/${APP_NAME}-iOS-Sim.app"
else
  RUST_TARGET="aarch64-apple-ios"
  SDK_NAME="iphoneos"
  SWIFT_TARGET="arm64-apple-ios${MIN_IOS}"
  APP_BUNDLE="${DIST_DIR}/${APP_NAME}-iOS.app"
fi

echo "==> Building Rust libbrowsish_ios.a (${RUST_TARGET}, ${PROFILE})..."
cargo build -p browsish-ios --target "${RUST_TARGET}" ${CARGO_FLAGS[@]+"${CARGO_FLAGS[@]}"}
RUST_LIB="${ROOT_DIR}/target/${RUST_TARGET}/${PROFILE}/libbrowsish_ios.a"

SDK_PATH="$(xcrun --sdk "${SDK_NAME}" --show-sdk-path)"
echo "==> Compiling Swift UIKit shell (${SWIFT_TARGET})..."

rm -rf "${APP_BUNDLE}"
mkdir -p "${APP_BUNDLE}"

SWIFT_FILES=(
  "${IOS_SRC}/AppDelegate.swift"
  "${IOS_SRC}/SceneDelegate.swift"
  "${IOS_SRC}/MetalHostView.swift"
  "${IOS_SRC}/IosNativeBridgeJS.swift"
  "${IOS_SRC}/BrowserViewController.swift"
)

xcrun --sdk "${SDK_NAME}" swiftc \
  "${SWIFT_OPT_FLAGS[@]}" \
  -module-name "${APP_NAME}" \
  -target "${SWIFT_TARGET}" \
  -sdk "${SDK_PATH}" \
  -import-objc-header "${IOS_SRC}/Browsish-Bridging-Header.h" \
  -I "${HEADER_DIR}" \
  "${SWIFT_FILES[@]}" \
  "${RUST_LIB}" \
  -lc++ \
  -framework UIKit \
  -framework WebKit \
  -framework Metal \
  -framework QuartzCore \
  -framework CoreGraphics \
  -framework CoreText \
  -framework CoreFoundation \
  -framework CoreMedia \
  -framework CoreVideo \
  -framework VideoToolbox \
  -framework ImageIO \
  -framework AuthenticationServices \
  -framework AVFoundation \
  -framework Security \
  -o "${APP_BUNDLE}/${APP_NAME}"

echo "==> Generating iOS app icons & Info.plist..."
sed \
  -e "s/\$(PRODUCT_MODULE_NAME)/${APP_NAME}/g" \
  -e "s/\$(MARKETING_VERSION)/0.1.0/g" \
  -e "s/\$(CURRENT_PROJECT_VERSION)/1/g" \
  "${IOS_SRC}/Info.plist" > "${APP_BUNDLE}/Info.plist"
printf "APPL????" > "${APP_BUNDLE}/PkgInfo"

python3 - "${APP_BUNDLE}" <<'PY'
import math, struct, sys, zlib
from pathlib import Path

out = Path(sys.argv[1])

def make_png(size: int) -> bytes:
    w = h = size
    cx = cy = (size - 1) / 2.0
    raw = bytearray()
    for y in range(h):
        raw.append(0)
        for x in range(w):
            t = y / max(1, h - 1)
            r = 12 + (6 - 12) * t
            g = 23 + (11 - 23) * t
            b = 46 + (22 - 46) * t
            d = math.hypot(x - cx, y - cy)
            glow = max(0.0, 1.0 - d / (size * 0.55)) ** 2
            r += 18 * glow
            g += 55 * glow
            b += 85 * glow
            ring_r = size * 0.28
            ring_w = max(1.5, size * 0.065)
            d_ring = abs(d - ring_r)
            if d_ring < ring_w * 0.65:
                blend = max(0.0, min(1.0, (ring_w * 0.65 - d_ring) / max(1.0, ring_w * 0.35)))
                r = r * (1 - blend) + 56 * blend
                g = g * (1 - blend) + 189 * blend
                b = b * (1 - blend) + 248 * blend
            line_w = max(1.2, size * 0.048)
            in_x = abs(x - cx) < ring_r * 0.85 and abs(y - cy) < line_w * 0.6
            in_y = abs(y - cy) < ring_r * 0.85 and abs(x - cx) < line_w * 0.6
            if in_x or in_y:
                r, g, b = 125, 211, 252
            raw.extend((int(min(255, r)), int(min(255, g)), int(min(255, b)), 255))

    def chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0)
    idat = zlib.compress(bytes(raw), 9)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", idat) + chunk(b"IEND", b"")

(out / "AppIcon60x60@2x.png").write_bytes(make_png(120))
(out / "AppIcon60x60@3x.png").write_bytes(make_png(180))
(out / "AppIcon76x76@2x.png").write_bytes(make_png(152))
PY

if [[ "${MODE}" == "sim" ]]; then
  codesign --force --sign - "${APP_BUNDLE}"
fi

echo "==> Built ${APP_BUNDLE}"

if [[ "${RUN_SIM}" -eq 1 ]]; then
  if ! xcrun simctl list devices booted | grep -q "(Booted)"; then
    SIM_UDID="$(xcrun simctl list devices available | sed -n 's/.*iPhone[^()]*(\([0-9A-F-]\{36\}\)).*/\1/p' | head -n 1)"
    if [[ -z "${SIM_UDID}" ]]; then
      echo "No available iPhone Simulator found." >&2
      exit 1
    fi
    echo "==> Booting iOS Simulator ${SIM_UDID}..."
    xcrun simctl boot "${SIM_UDID}"
    xcrun simctl bootstatus "${SIM_UDID}" -b
  fi
  echo "==> Installing and launching on booted iOS Simulator..."
  xcrun simctl terminate booted "${BUNDLE_ID}" >/dev/null 2>&1 || true
  xcrun simctl install booted "${APP_BUNDLE}"
  LAUNCH_ENV=()
  if [[ -n "${REMOTE_URL}" ]]; then
    LAUNCH_ENV+=("SIMCTL_CHILD_BROWSISH_REMOTE=${REMOTE_URL}")
  fi
  if [[ -n "${INITIAL_URL}" ]]; then
    LAUNCH_ENV+=("SIMCTL_CHILD_BROWSISH_INITIAL_URL=${INITIAL_URL}")
  fi
  if [[ "${SHOW_HUD}" -eq 1 ]]; then
    LAUNCH_ENV+=("SIMCTL_CHILD_BROWSISH_SHOW_HUD=1")
  fi
  env ${LAUNCH_ENV[@]+"${LAUNCH_ENV[@]}"} xcrun simctl launch booted "${BUNDLE_ID}"
fi
