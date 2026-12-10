# Browsish iOS

Native iOS app using the same hybrid architecture as `browsish-desktop`:

- **Foreground (`WKWebView`, transparent):** Renders 100% of the shared web UI (dashboard, Bouncer auth, mobile bottom bar, tabs, URL bar, overlays, accessibility tree, and touch gesture/keyboard input).
- **Background (`MetalHostView` → `CAMetalLayer`):** Driven directly by Rust `browsish-native-core` (`skia-safe` Metal GPU + `bvs-proto` + `tokio-tungstenite` + 120Hz `KineticScroller`) via the C ABI in `crates/browsish-ios`.

## Prerequisites

- Xcode with iOS SDK and Simulator installed
- Rust iOS targets:
  ```bash
  rustup target add aarch64-apple-ios aarch64-apple-ios-sim
  ```

## Quick Start (iOS Simulator)

Boot an iOS Simulator, then build and launch directly:

```bash
# Default cloud host (https://browsish.semistrict.com)
./scripts/build-ios.sh --run

# Against a local browsish-server (e.g. --synth) with the Metal HUD visible
./scripts/build-ios.sh --run --remote http://127.0.0.1:4747 --hud
```

## Device & XCFramework Builds

```bash
# Physical iOS device app binary (arm64)
./scripts/build-ios.sh --device --release

# Universal Rust XCFramework (device + simulator) for embedding in an Xcode project
./scripts/build-ios.sh --xcframework --release
```
