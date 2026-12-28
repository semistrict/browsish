# Capturing and replaying real websites

`scripts/site-capture.mjs` captures real interactive websites (YouTube, news sites, SPAs, and MSE video/audio) into local gitignored archives under `.local-captures/<name>/`, then replays them offline through the full Browsish stack (`browsish-chrome` -> `relay.mjs` -> `shaper.py` -> headless Chrome viewer).

## Why this exists

Static MHTML snapshots (`scripts/capture-fixture.mjs`) cannot run JavaScript waterfalls, SPA clicks, or adaptive video playback, and synthetic pages (`tests/slow_net/pages.mjs`) miss real-world asset graphs.
`tests/sites/proxy.mjs` intercepts HTTP and HTTPS traffic with a single reusable EC P-256 keypair so one Chromium `--ignore-certificate-errors-spki-list` flag trusts every host without modifying the system trust store.
In replay mode, a four-tier matcher handles exact URLs, normalized URLs without volatile tracking or YouTube playback parameters, semantic JSON POST keys (GraphQL and Innertube), byte-range media slicing across CDN edge hosts, and clean `204` answers for third-party telemetry beacons.

## Recording a website locally

Archives are written under `.local-captures/<name>/` (ignored by Git so captured third-party assets are never committed).

```bash
# Automated YouTube homepage load + click a video + play
env PATH="/work/.hotbed/bin:$PATH" node scripts/site-capture.mjs record youtube \
  https://www.youtube.com/ --flow youtube --bin target/release/browsish-chrome/chrome

# Automated page load for any news or web app (for example CNN)
env PATH="/work/.hotbed/bin:$PATH" node scripts/site-capture.mjs record cnn \
  https://www.cnn.com/ --flow page-load --bin target/release/browsish-chrome/chrome

# Interactive capture: opens Browsish so you can click, scroll, and play freely
node scripts/site-capture.mjs record my-flow https://www.youtube.com/ --flow interactive
```

Inspect what was captured:

```bash
node scripts/site-capture.mjs inspect youtube
```

## Replaying offline behind a slow network

Run on Linux as root to replay against `tests/slow_net/shaper.py` (`800k`, `mobile`, `poor`, `distant`, or `good`, plus `--down-kbps`, `--rtt-ms`, and `--loss` overrides) and optionally save a viewer filmstrip with `--screenshots`:

```bash
sudo -n env "PATH=$PATH" node scripts/site-capture.mjs replay youtube \
  --profile 800k \
  --bin target/release/browsish-chrome/chrome \
  --client client/dist \
  --screenshots /tmp/youtube-filmstrip \
  --json /tmp/youtube-800k.json
```

Replay reports time to first paint, time until 90% of images arrive, wire bytes split by lane (`/ws`, `/image-stream`, `/media-stream?lane=video`, `/media-stream?lane=audio`), first video frame and first audio sound latencies, video freeze gaps, `AudioWorklet` audio gaps and lead-time percentiles, proxy hit/miss counts, and shaper drops.
