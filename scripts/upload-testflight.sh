#!/usr/bin/env bash
set -euo pipefail

# Archive Browsish for iOS and upload it to TestFlight (App Store Connect).
#
# Private values come from the environment or $BROWSISH_SHIP_ENV
# (default ~/.config/browsish/ship.env, outside git checkouts):
#   APPLE_TEAM_ID    10-character Apple Developer Team ID
#   ASC_KEY_ID       App Store Connect API Key ID (optional; enables headless upload)
#   ASC_ISSUER_ID    App Store Connect API Issuer UUID
#   ASC_KEY_PATH     Path to AuthKey_<ASC_KEY_ID>.p8
#
# Usage:
#   scripts/upload-testflight.sh [--version X.Y.Z] [--build N] [--team TEAM_ID] [--archive-only|--organizer]

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
SHIP_ENV="${BROWSISH_SHIP_ENV:-$HOME/.config/browsish/ship.env}"
if [[ -f "${SHIP_ENV}" ]]; then
  while IFS='=' read -r k v; do
    [[ -z "${k}" || "${k}" == \#* ]] && continue
    k="${k// /}"
    v="${v%\"}"
    v="${v#\"}"
    if [[ -z "${!k:-}" ]]; then
      export "${k}=${v}"
    fi
  done < "${SHIP_ENV}"
fi

VERSION=""
BUILD_NUM="$(date -u +%Y%m%d%H%M)"
TEAM_ID="${APPLE_TEAM_ID:-}"
MODE="upload"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version) VERSION="$2"; shift 2 ;;
    --build) BUILD_NUM="$2"; shift 2 ;;
    --team) TEAM_ID="$2"; shift 2 ;;
    --archive-only) MODE="archive-only"; shift ;;
    --organizer) MODE="organizer"; shift ;;
    -h|--help)
      sed -n '3,16p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

if [[ -z "${TEAM_ID}" ]]; then
  echo "error: set APPLE_TEAM_ID (in env or ${SHIP_ENV}) or pass --team TEAM_ID" >&2
  exit 1
fi

OUT_DIR="${ROOT_DIR}/target/ios-testflight"
ARCHIVE_PATH="${OUT_DIR}/Browsish-${BUILD_NUM}.xcarchive"
EXPORT_DIR="${OUT_DIR}/export-${BUILD_NUM}"
EXPORT_PLIST="${OUT_DIR}/ExportOptions.plist"
mkdir -p "${OUT_DIR}"
rm -rf "${ARCHIVE_PATH}" "${EXPORT_DIR}"

AUTH_ARGS=()
if [[ -n "${ASC_KEY_PATH:-}" && -n "${ASC_KEY_ID:-}" && -n "${ASC_ISSUER_ID:-}" ]]; then
  if [[ ! -f "${ASC_KEY_PATH}" ]]; then
    echo "error: ASC_KEY_PATH not found: ${ASC_KEY_PATH}" >&2
    exit 1
  fi
  AUTH_ARGS=(
    -authenticationKeyPath "${ASC_KEY_PATH}"
    -authenticationKeyID "${ASC_KEY_ID}"
    -authenticationKeyIssuerID "${ASC_ISSUER_ID}"
  )
fi

ARCHIVE_OVERRIDES=(
  "DEVELOPMENT_TEAM=${TEAM_ID}"
  "CURRENT_PROJECT_VERSION=${BUILD_NUM}"
)
if [[ -n "${VERSION}" ]]; then
  ARCHIVE_OVERRIDES+=("MARKETING_VERSION=${VERSION}")
fi

echo "==> Archiving Browsish iOS (build ${BUILD_NUM}${VERSION:+, version ${VERSION}})..."
xcodebuild \
  -project "${ROOT_DIR}/ios/Browsish.xcodeproj" \
  -scheme Browsish \
  -configuration Release \
  -destination 'generic/platform=iOS' \
  -archivePath "${ARCHIVE_PATH}" \
  "${ARCHIVE_OVERRIDES[@]}" \
  "${AUTH_ARGS[@]+"${AUTH_ARGS[@]}"}" \
  -allowProvisioningUpdates \
  archive

echo "==> Archive created: ${ARCHIVE_PATH}"

if [[ "${MODE}" == "archive-only" ]]; then
  exit 0
fi

if [[ "${MODE}" == "organizer" ]]; then
  echo "==> Opening archive in Xcode Organizer (click Distribute App -> TestFlight & App Store)..."
  open "${ARCHIVE_PATH}"
  exit 0
fi

cat > "${EXPORT_PLIST}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>method</key>
    <string>app-store-connect</string>
    <key>destination</key>
    <string>upload</string>
    <key>signingStyle</key>
    <string>automatic</string>
    <key>teamID</key>
    <string>${TEAM_ID}</string>
    <key>uploadSymbols</key>
    <true/>
    <key>manageAppVersionAndBuildNumber</key>
    <false/>
</dict>
</plist>
EOF

echo "==> Exporting and uploading to TestFlight (App Store Connect)..."
xcodebuild \
  -exportArchive \
  -archivePath "${ARCHIVE_PATH}" \
  -exportPath "${EXPORT_DIR}" \
  -exportOptionsPlist "${EXPORT_PLIST}" \
  "${AUTH_ARGS[@]+"${AUTH_ARGS[@]}"}" \
  -allowProvisioningUpdates

echo "==> Upload submitted to App Store Connect / TestFlight (build ${BUILD_NUM})."
