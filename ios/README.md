# Browsish iOS

Native iOS app using the same hybrid architecture as `browsish-desktop`:

- **Foreground (`WKWebView`, transparent):** Renders 100% of the shared web UI (dashboard, Bouncer auth, mobile bottom bar, tabs, URL bar, overlays, accessibility tree, and touch gesture/keyboard input).
- **Background (`MetalHostView` → `CAMetalLayer`):** Driven directly by Rust `browsish-native-core` (`skia-safe` Metal GPU + `bvs-proto` + `tokio-tungstenite` + 120Hz `KineticScroller` + Apple VideoToolbox hardware video → zero-copy `CVMetalTextureCache`) via the C ABI in `crates/browsish-ios`.

## Prerequisites

- Xcode with iOS SDK and Simulator installed
- Rust iOS targets:
  ```bash
  rustup target add aarch64-apple-ios aarch64-apple-ios-sim
  ```

## Running from Xcode (Physical iPhone & TestFlight)

Open `ios/Browsish.xcodeproj` in Xcode:

1. Select the **Browsish** target → **Signing & Capabilities** → choose your Apple Developer Team.
2. Pick a Simulator or connected iPhone and press **Run** (`⌘R`).
3. Xcode's **Build Rust browsish-ios** Run Script phase automatically builds `libbrowsish_ios.a` for the active SDK (`aarch64-apple-ios-sim` or `aarch64-apple-ios`) and configuration (`Debug` or `Release`).

## TestFlight Distribution

One-time setup in [App Store Connect](https://appstoreconnect.apple.com/apps):
1. Create an iOS app with Bundle ID `com.semistrict.browsish.ios`.
2. For headless CLI uploads, create an App Store Connect API Key (**Users and Access → Integrations → App Store Connect API**, role *App Manager*), download `AuthKey_<KEY_ID>.p8`, and add to `~/.config/browsish/ship.env`:
   ```sh
   APPLE_TEAM_ID=YOUR_TEAM_ID
   ASC_KEY_ID=YOUR_KEY_ID
   ASC_ISSUER_ID=YOUR_ISSUER_UUID
   ASC_KEY_PATH=/path/to/AuthKey_YOUR_KEY_ID.p8
   ```
3. Archive and upload:
   ```bash
   # Automated headless upload to TestFlight
   ./scripts/upload-testflight.sh

   # Or archive and open in Xcode Organizer (2-click upload with your Apple ID)
   ./scripts/upload-testflight.sh --organizer
   ```

## Command-Line Quick Start (iOS Simulator)

```bash
# Default cloud host (https://browsish.semistrict.com)
./scripts/build-ios.sh --run

# Against a local browsish-server (e.g. --synthetic) with the Metal HUD visible
./scripts/build-ios.sh --run --remote http://127.0.0.1:4747 --hud
```

## Device & XCFramework Builds

```bash
# Physical iOS device app binary (arm64)
./scripts/build-ios.sh --device --release

# Universal Rust XCFramework (device + simulator)
./scripts/build-ios.sh --xcframework --release
```
