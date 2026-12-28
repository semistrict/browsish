#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIST_DIR="${ROOT_DIR}/dist"
APP_NAME="Browsish"
BUNDLE_ID="com.semistrict.browsish"
VERSION="${BROWSISH_VERSION:-0.1.0}"
SIGN_IDENTITY="${MACOS_SIGN_IDENTITY:-$(security find-identity -v -p codesigning | sed -n 's/.*"\(Developer ID Application: [^"]*\)".*/\1/p' | head -n 1)}"
if [[ -z "${SIGN_IDENTITY}" ]]; then
  echo "No Developer ID Application signing identity found (set MACOS_SIGN_IDENTITY)." >&2
  exit 1
fi
APP_BUNDLE="${DIST_DIR}/${APP_NAME}.app"
DMG_PATH="${DIST_DIR}/${APP_NAME}-macOS-arm64.dmg"

mkdir -p "${DIST_DIR}"

echo "==> Building release ${APP_NAME} binary..."
cargo build --release -p browsish-desktop --bin "${APP_NAME}"

BIN_PATH="${ROOT_DIR}/target/release/${APP_NAME}"
if [[ ! -x "${BIN_PATH}" ]]; then
  echo "Expected binary at ${BIN_PATH}" >&2
  exit 1
fi

echo "==> Generating Browsish.icns app icon..."
ICONSET_DIR="$(mktemp -d)/Browsish.iconset"
mkdir -p "${ICONSET_DIR}"
python3 - "${ICONSET_DIR}" <<'PY'
import math, struct, sys, zlib
from pathlib import Path

iconset = Path(sys.argv[1])

def make_png(size: int) -> bytes:
    w = h = size
    cx = cy = (size - 1) / 2.0
    radius = size * 0.44
    corner = size * 0.22
    raw = bytearray()
    for y in range(h):
        raw.append(0)
        for x in range(w):
            # Rounded-rect squircle mask
            dx = max(abs(x - cx) - (size * 0.46 - corner), 0.0)
            dy = max(abs(y - cy) - (size * 0.46 - corner), 0.0)
            dist_edge = math.hypot(dx, dy) - corner
            if dist_edge > 1.0:
                raw.extend((0, 0, 0, 0))
                continue
            alpha = max(0.0, min(1.0, 0.5 - dist_edge))
            # Dark navy vertical gradient
            t = y / max(1, h - 1)
            r = 12 + (6 - 12) * t
            g = 23 + (11 - 23) * t
            b = 46 + (22 - 46) * t
            # Subtle radial cyan glow
            d = math.hypot(x - cx, y - cy)
            glow = max(0.0, 1.0 - d / (size * 0.55)) ** 2
            r += 18 * glow
            g += 55 * glow
            b += 85 * glow
            # Vector globe ring & crosshair (matching Browsish logo)
            ring_r = size * 0.28
            ring_w = max(1.5, size * 0.065)
            d_ring = abs(d - ring_r)
            if d_ring < ring_w * 0.65:
                blend = max(0.0, min(1.0, (ring_w * 0.65 - d_ring) / max(1.0, ring_w * 0.35)))
                r = r * (1 - blend) + 56 * blend
                g = g * (1 - blend) + 189 * blend
                b = b * (1 - blend) + 248 * blend
            # Crosshair lines inside ring
            line_w = max(1.2, size * 0.048)
            in_x = abs(x - cx) < ring_r * 0.85 and abs(y - cy) < line_w * 0.6
            in_y = abs(y - cy) < ring_r * 0.85 and abs(x - cx) < line_w * 0.6
            if in_x or in_y:
                r, g, b = 125, 211, 252
            raw.extend((int(min(255, r)), int(min(255, g)), int(min(255, b)), int(alpha * 255)))

    def chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0)
    idat = zlib.compress(bytes(raw), 9)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", idat) + chunk(b"IEND", b"")

for s in [16, 32, 128, 256, 512]:
    (iconset / f"icon_{s}x{s}.png").write_bytes(make_png(s))
    (iconset / f"icon_{s}x{s}@2x.png").write_bytes(make_png(s * 2))
PY
iconutil -c icns "${ICONSET_DIR}" -o "${DIST_DIR}/Browsish.icns"
rm -rf "$(dirname "${ICONSET_DIR}")"

echo "==> Assembling ${APP_BUNDLE}..."
rm -rf "${APP_BUNDLE}"
mkdir -p "${APP_BUNDLE}/Contents/MacOS" "${APP_BUNDLE}/Contents/Resources"
cp "${BIN_PATH}" "${APP_BUNDLE}/Contents/MacOS/${APP_NAME}"
cp "${DIST_DIR}/Browsish.icns" "${APP_BUNDLE}/Contents/Resources/Browsish.icns"

cat > "${APP_BUNDLE}/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleDevelopmentRegion</key>
    <string>en</string>
    <key>CFBundleDisplayName</key>
    <string>${APP_NAME}</string>
    <key>CFBundleExecutable</key>
    <string>${APP_NAME}</string>
    <key>CFBundleIconFile</key>
    <string>Browsish</string>
    <key>CFBundleIdentifier</key>
    <string>${BUNDLE_ID}</string>
    <key>CFBundleInfoDictionaryVersion</key>
    <string>6.0</string>
    <key>CFBundleName</key>
    <string>${APP_NAME}</string>
    <key>CFBundlePackageType</key>
    <string>APPL</string>
    <key>CFBundleShortVersionString</key>
    <string>${VERSION}</string>
    <key>CFBundleVersion</key>
    <string>${VERSION}</string>
    <key>CFBundleURLTypes</key>
    <array>
        <dict>
            <key>CFBundleURLName</key>
            <string>Web site URL</string>
            <key>CFBundleTypeRole</key>
            <string>Viewer</string>
            <key>CFBundleURLSchemes</key>
            <array>
                <string>http</string>
                <string>https</string>
            </array>
        </dict>
        <dict>
            <key>CFBundleURLName</key>
            <string>Browsish app link</string>
            <key>CFBundleTypeRole</key>
            <string>Viewer</string>
            <key>CFBundleURLSchemes</key>
            <array>
                <string>browsish</string>
            </array>
        </dict>
    </array>
    <key>LSApplicationCategoryType</key>
    <string>public.app-category.productivity</string>
    <key>LSMinimumSystemVersion</key>
    <string>13.5</string>
    <key>NSHighResolutionCapable</key>
    <true/>
    <key>NSSupportsAutomaticGraphicsSwitching</key>
    <true/>
</dict>
</plist>
EOF

CODESIGN_ENTITLEMENTS_ARGS=()
ENTITLEMENTS_TMP=""
if [[ -n "${BROWSISH_PROVISIONING_PROFILE:-}" ]]; then
  if [[ ! -f "${BROWSISH_PROVISIONING_PROFILE}" ]]; then
    echo "BROWSISH_PROVISIONING_PROFILE not found: ${BROWSISH_PROVISIONING_PROFILE}" >&2
    exit 1
  fi
  echo "==> Embedding provisioning profile and extracting entitlements..."
  cp "${BROWSISH_PROVISIONING_PROFILE}" "${APP_BUNDLE}/Contents/embedded.provisionprofile"
  ENTITLEMENTS_TMP="$(mktemp -d)/Browsish.entitlements"
  PROFILE_PLIST="$(dirname "${ENTITLEMENTS_TMP}")/profile.plist"
  security cms -D -i "${BROWSISH_PROVISIONING_PROFILE}" > "${PROFILE_PLIST}"
  plutil -extract Entitlements xml1 -o "${ENTITLEMENTS_TMP}" "${PROFILE_PLIST}"
  CODESIGN_ENTITLEMENTS_ARGS=(--entitlements "${ENTITLEMENTS_TMP}")
  echo "==> Entitlements extracted from provisioning profile:"
  cat "${ENTITLEMENTS_TMP}"
else
  echo "==> No BROWSISH_PROVISIONING_PROFILE set; signing without restricted Apple browser entitlements (Touch ID fallback active)."
fi

# The installed app must be usable by accounts other than the packager.
chmod -R a+rX "${APP_BUNDLE}"
echo "==> Signing ${APP_BUNDLE} with hardened runtime..."
if [[ ${#CODESIGN_ENTITLEMENTS_ARGS[@]} -gt 0 ]]; then
  codesign --force --deep --options runtime --timestamp \
    "${CODESIGN_ENTITLEMENTS_ARGS[@]}" \
    --sign "${SIGN_IDENTITY}" \
    "${APP_BUNDLE}"
else
  codesign --force --deep --options runtime --timestamp \
    --sign "${SIGN_IDENTITY}" \
    "${APP_BUNDLE}"
fi
if [[ -n "${ENTITLEMENTS_TMP}" ]]; then
  rm -rf "$(dirname "${ENTITLEMENTS_TMP}")"
fi
codesign --verify --deep --strict --verbose=2 "${APP_BUNDLE}"

NOTARY_ARGS=()
if [[ -n "${APPLE_NOTARY_KEY:-}" ]]; then
  # An App Store Connect API key, which unlike a keychain profile can be read while the screen is locked.
  NOTARY_ARGS=(--key "${APPLE_NOTARY_KEY}" --key-id "${APPLE_NOTARY_KEY_ID}" --issuer "${APPLE_NOTARY_ISSUER_ID}")
elif [[ -n "${NOTARY_KEYCHAIN_PROFILE:-}" ]]; then
  NOTARY_ARGS=(--keychain-profile "${NOTARY_KEYCHAIN_PROFILE}")
elif [[ -n "${APPLE_ID:-}" && -n "${APPLE_APP_PASSWORD:-}" && -n "${APPLE_TEAM_ID:-}" ]]; then
  NOTARY_ARGS=(--apple-id "${APPLE_ID}" --password "${APPLE_APP_PASSWORD}" --team-id "${APPLE_TEAM_ID}")
fi

notarize_artifact() {
  local artifact="$1"
  echo "==> Submitting ${artifact} to Apple notarization service..."
  local submission
  submission="$(xcrun notarytool submit "${artifact}" "${NOTARY_ARGS[@]}" --wait --output-format json)"
  local sub_id sub_status
  sub_id="$(plutil -extract id raw - <<<"${submission}")"
  sub_status="$(plutil -extract status raw - <<<"${submission}")"
  if [[ "${sub_status}" != "Accepted" ]]; then
    echo "Notarization ${sub_id} failed with status: ${sub_status}" >&2
    xcrun notarytool log "${sub_id}" "${NOTARY_ARGS[@]}" >&2 || true
    exit 1
  fi
  echo "==> Notarization ${sub_id} accepted."
}

if [[ ${#NOTARY_ARGS[@]} -gt 0 ]]; then
  APP_ZIP="$(mktemp -d)/${APP_NAME}.zip"
  ditto -c -k --keepParent "${APP_BUNDLE}" "${APP_ZIP}"
  notarize_artifact "${APP_ZIP}"
  rm -rf "$(dirname "${APP_ZIP}")"
  echo "==> Stapling notarization ticket to ${APP_BUNDLE}..."
  xcrun stapler staple "${APP_BUNDLE}"
  xcrun stapler validate "${APP_BUNDLE}"
  spctl --assess --type execute --verbose=4 "${APP_BUNDLE}"
fi

echo "==> Building DMG ${DMG_PATH}..."
DMG_STAGE="$(mktemp -d)"
cp -R "${APP_BUNDLE}" "${DMG_STAGE}/${APP_NAME}.app"
ln -s /Applications "${DMG_STAGE}/Applications"
rm -f "${DMG_PATH}"
hdiutil create -volname "${APP_NAME}" -srcfolder "${DMG_STAGE}" -ov -format UDZO "${DMG_PATH}"
rm -rf "${DMG_STAGE}"

echo "==> Signing DMG..."
codesign --force --timestamp --sign "${SIGN_IDENTITY}" "${DMG_PATH}"
codesign --verify --verbose=2 "${DMG_PATH}"

if [[ ${#NOTARY_ARGS[@]} -gt 0 ]]; then
  notarize_artifact "${DMG_PATH}"
  echo "==> Stapling notarization ticket to ${DMG_PATH}..."
  xcrun stapler staple "${DMG_PATH}"
  xcrun stapler validate "${DMG_PATH}"
  spctl --assess --type open --context context:primary-signature --verbose=4 "${DMG_PATH}"
else
  echo "NOTE: Signed with Developer ID but NOT notarized yet (set APPLE_NOTARY_KEY + APPLE_NOTARY_KEY_ID + APPLE_NOTARY_ISSUER_ID, NOTARY_KEYCHAIN_PROFILE, or APPLE_ID + APPLE_APP_PASSWORD + APPLE_TEAM_ID)."
fi

(cd "${DIST_DIR}" && shasum -a 256 "$(basename "${DMG_PATH}")" > "$(basename "${DMG_PATH}").sha256")
echo "==> Done: ${DMG_PATH}"
ls -lh "${DMG_PATH}" "${DMG_PATH}.sha256"
