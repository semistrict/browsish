#!/usr/bin/env bash
# Packages Loopin.app for distribution: a Developer ID-signed, notarized and stapled app in a
# signed, notarized and stapled DMG, at apps/mac/build/Loopin-<version>-macOS-<arch>.dmg (plus its
# .sha256). Run `pnpm --filter @loopin/mac package`, which builds the app first (scripts/bundle.sh).
#
#   NOTARY_KEYCHAIN_PROFILE=<profile> scripts/package.sh
#   APPLE_NOTARY_KEY=<p8> APPLE_NOTARY_KEY_ID=<id> APPLE_NOTARY_ISSUER_ID=<uuid> scripts/package.sh
#
# Either NOTARY_KEYCHAIN_PROFILE or the App Store Connect API key variables authenticate notarytool.
# MACOS_SIGN_IDENTITY overrides the signing identity (default: the first "Developer ID Application").
set -euo pipefail

mac_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
build_dir="$mac_dir/build"
app="$build_dir/Loopin.app"

notary_auth=()
if [[ -n "${APPLE_NOTARY_KEY:-}" && -n "${APPLE_NOTARY_KEY_ID:-}" && -n "${APPLE_NOTARY_ISSUER_ID:-}" ]]; then
  notary_auth=(--key "$APPLE_NOTARY_KEY" --key-id "$APPLE_NOTARY_KEY_ID" --issuer "$APPLE_NOTARY_ISSUER_ID")
elif [[ -n "${NOTARY_KEYCHAIN_PROFILE:-}" ]]; then
  notary_auth=(--keychain-profile "$NOTARY_KEYCHAIN_PROFILE")
else
  echo "error: set APPLE_NOTARY_KEY/APPLE_NOTARY_KEY_ID/APPLE_NOTARY_ISSUER_ID or NOTARY_KEYCHAIN_PROFILE" >&2
  exit 1
fi
identity="${MACOS_SIGN_IDENTITY:-$(security find-identity -v -p codesigning |
  sed -n 's/.*"\(Developer ID Application: [^"]*\)".*/\1/p' | head -n 1)}"
[[ -n "$identity" ]] || { echo "error: no Developer ID Application identity (set MACOS_SIGN_IDENTITY)" >&2; exit 1; }
[[ -d "$app" ]] || { echo "error: $app is missing; build it with: pnpm --filter @loopin/mac bundle" >&2; exit 1; }

version="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app/Contents/Info.plist")"
dmg="$build_dir/Loopin-$version-macOS-$(uname -m).dmg"

notarize() {
  echo "==> Notarizing $(basename "$1")"
  local result id status
  result="$(xcrun notarytool submit "$1" "${notary_auth[@]}" --wait --output-format json)"
  id="$(plutil -extract id raw - <<<"$result")"
  status="$(plutil -extract status raw - <<<"$result")"
  if [[ "$status" != "Accepted" ]]; then
    echo "error: notarization $id ended $status" >&2
    xcrun notarytool log "$id" "${notary_auth[@]}" >&2 || true
    exit 1
  fi
}

# Re-sign bundle.sh's ad-hoc build with the hardened runtime, nested code first.
echo "==> Signing as $identity"
codesign --force --options runtime --timestamp --sign "$identity" \
  --entitlements "$mac_dir/Resources/cli.entitlements" "$app/Contents/Helpers/loopin"
codesign --force --options runtime --timestamp --sign "$identity" "$app"
codesign --verify --deep --strict "$app"
"$app/Contents/Helpers/loopin" --version >/dev/null # still runs under the hardened runtime

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
ditto -c -k --keepParent "$app" "$work/Loopin.zip"
notarize "$work/Loopin.zip"
xcrun stapler staple "$app"
spctl --assess --type execute "$app"

echo "==> Building $(basename "$dmg")"
mkdir "$work/dmg"
ditto "$app" "$work/dmg/Loopin.app"
ln -s /Applications "$work/dmg/Applications"
rm -f "$dmg"
hdiutil create -volname Loopin -srcfolder "$work/dmg" -format UDZO -quiet "$dmg"
codesign --force --timestamp --sign "$identity" "$dmg"
notarize "$dmg"
xcrun stapler staple "$dmg"
spctl --assess --type open --context context:primary-signature "$dmg"

(cd "$build_dir" && shasum -a 256 "$(basename "$dmg")" >"$(basename "$dmg").sha256")
echo "$dmg"
