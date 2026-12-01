# Deploying Browsish on Linux & WAN (WebTransport HTTP/3 + WebSocket)

## 1. Build Linux `browsish-chromium` + Server + Client

```bash
# Build patched Chromium headless_shell for Linux (x86_64 or arm64)
chmod +x chromium/build_linux.sh
./chromium/build_linux.sh

# Build release server + static CanvasKit web client
cargo build --release -p browsish-server
pnpm --dir client install --frozen-lockfile
pnpm --dir client run build
```

## 2. Launch with WebTransport (HTTP/3 QUIC) + WebSocket Fallback

### Local / Tailscale / LAN (Zero-Config Self-Signed 14-Day ECDSA Cert)
```bash
./target/release/browsish-server \
  --listen 0.0.0.0:4747 \
  --wt-listen 0.0.0.0:4748 \
  --wt-san my-host.tailnet.ts.net \
  --client-dir ./client/dist \
  --chromium-bin ./vendor/chromium/src/out/BrowsishLinux/headless_shell \
  --start-url https://news.ycombinator.com
```
- The server automatically generates an ephemeral 14-day ECDSA certificate and publishes its SHA-256 fingerprint at `GET /api/wt-info`.
- Modern Chromium/Firefox clients automatically connect over **WebTransport (HTTP/3 QUIC)** with zero-head-of-line-blocking unidirectional streams for `<canvas>`/`<video>` textures and audio, and transparently fall back to **WebSocket (`/ws`)** if UDP/QUIC is blocked (or when `?transport=ws` is set).

### Public WAN with CA-Signed TLS Certificate (Let's Encrypt / Caddy)
```bash
./target/release/browsish-server \
  --listen 127.0.0.1:4747 \
  --wt-listen 0.0.0.0:4748 \
  --wt-cert /etc/letsencrypt/live/browsish.example.com/fullchain.pem \
  --wt-key /etc/letsencrypt/live/browsish.example.com/privkey.pem \
  --client-dir ./client/dist \
  --chromium-bin ./vendor/chromium/src/out/BrowsishLinux/headless_shell
```
- Put Caddy/Nginx in front of `127.0.0.1:4747` for HTTPS + WSS on TCP `443`.
- Open **UDP `4748`** in your firewall for direct HTTP/3 QUIC WebTransport traffic.

## 3. Systemd Unit
Install [browsish-server.service](../deploy/browsish-server.service):
```bash
sudo cp deploy/browsish-server.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now browsish-server
```
