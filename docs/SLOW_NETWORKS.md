# Slow networks

`tests/slow_net/bench.mjs` measures how Browsish feels to a viewer on a slow connection, and what a
change does to it:

```
browsish-server (Chromium) -> relay.mjs (the Cloudflare hop) -> shaper.py (the link) -> headless Chrome
```

- **The link** is a network namespace behind two TUN devices, with delay, a rate, a queue that
  drops what overflows, and random loss. TCP runs over it for real. (The viewer's own "Network"
  setting, `client/src/transport/netsim.ts`, delays messages once they have arrived, so it shows
  none of this.)
- **The relay** takes WebSocket frames from the server as fast as they come and buffers them without
  limit, as the Durable Object does, so the server never notices a viewer that lags.
- **The pages** (`pages.mjs`) paint a stamp, the time and the number of keys taken, which is read
  back from the viewer's pixels: what counts is what shows.

| Profile | Round trip | Down | Loss |
|---|---|---|---|
| `good` | 30 ms | 10 Mbps | 0 |
| `mobile` | 80 ms | 2 Mbps | 1% |
| `poor` | 200 ms | 400 kbps | 2% |
| `distant` | 250 ms | 10 Mbps | 0.5% |

## Running it

On Linux, as root, with a Browsish Chrome bundle. To compare a server change without relinking
Chrome, build only `browsish-server` and name it with `server=`. This compares display list patches
([PROTOCOL.md](PROTOCOL.md#display-list-patches)) off and on:

```bash
V=server=target/release/browsish-server,client=client/dist,query=transport=ws
sudo -n env "PATH=$PATH" "HOME=$HOME" node tests/slow_net/bench.mjs \
  --bin target/release/browsish-chrome/chrome \
  --variant whole:$V,without=patches --variant patches:$V \
  --profiles mobile,poor --workloads typing,ticker
```

Times mean something only on a host with CPU to spare: use `hotbed run --bench`. A run whose link was
served late is marked `LATE`, tried again, and counted at the end. The bytes sent are right on any
host.

## Deterministic playback reproductions

From the repo root with Node 26, run all five cases or select one by name.
No browser, network, build, or external recording is required.

```bash
node --test tests/slow_net/replay.mjs
node --test --test-name-pattern="Magnets" tests/slow_net/replay.mjs
```

The regular client test suite runs these same cases via `client/tests/playback_replay.test.mjs`.

- **Magnets** checks that two long delivery stalls followed by bursts preserve all speech with at most one rebuffer.
- **Game Boy embed** and **Me at the zoo** allow one initial rebuffer, then check for gaps and overlaps with less than half a second of queued sound.
- **Distant viewer** replays another 21 seconds of Magnets at a measured 750 ms round trip and checks that the first recovery covers the remaining bursts.
- **Buffered probe** checks that a 192 KiB response delivered in one 1.1 ms burst during a 791 ms request cannot raise the speed reported to the remote browser above the preceding measured rate.

The audio cases replay timing only from the December 28, 2026 Browsish recordings.
They send synthetic 20 ms PCM packets through the real player at the recorded audio clock times and report gaps between surviving sources.
The recordings start at different points in playback, so each selected interval starts with an empty queue and gap durations can differ from the original.
This isolates scheduling after decoding and cannot identify what delayed the packets upstream or reproduce a video decoder freeze.

## Media playback

A player inside a cross-origin iframe times uncached segment downloads from a local origin.
The first viewer connects through a 2 Mbps link. A second viewer joins without a limit.
The player should measure the slower rate until that viewer leaves, then recover.
The video test checks a paused frame after switching away and after connecting again.

```bash
sudo -n env "PATH=$PATH" "HOME=$HOME" node tests/slow_net/media.mjs target/release/browsish-chrome/chrome
sudo -n env "PATH=$PATH" "HOME=$HOME" node tests/slow_net/av_sync.mjs target/release/browsish-chrome/chrome
node tests/e2e/test_video_resume.mjs target/release/browsish-chrome/chrome client/dist
```

To capture and replay real interactive websites (YouTube, news sites, SPAs) offline behind the same shaped link, see [SITE_CAPTURE.md](SITE_CAPTURE.md).

## What it has shown

Display list patches, 2026-12-26: median time from a key press to its effect on the viewer's screen,
over 3 rounds, with the data sent in a run.

| Page | Profile | Whole | Patches | Sent whole | Sent as patches |
|---|---|---:|---:|---:|---:|
| Typing | `mobile` | 252 ms | 106 ms | 975 KB | 35 KB |
| Typing | `poor` | 8979 ms | 234 ms | 1001 KB | 35 KB |
| Live ticker | `mobile` | 11537 ms | 114 ms | 3733 KB | 196 KB |
| Live ticker | `poor` | not within 45 s | 371 ms | | 188 KB |
| Scrolling | `poor` | not within 45 s | 391 ms | | 106 KB |
| Scrolling | `distant` | 7089 ms | 367 ms | 1377 KB | 96 KB |
| Images loading | `poor` | 7850 ms | 683 ms | 742 KB | 159 KB |
| Images loading | `distant` | 305 ms | 287 ms | 758 KB | 158 KB |

Images on a stream of their own ([PROTOCOL.md](PROTOCOL.md#image-stream)), 2026-12-26: the wait of the
slowest one key press in twenty while twelve images load, over 5 rounds. The median, the time until
every image shows and the data sent are the same either way.

| Profile | With the rest | On their own |
|---|---:|---:|
| `poor` | 2846 ms | 1066 ms |
| `distant` | 570 ms | 297 ms |
| `mobile` | 417 ms | 214 ms |

12 of those 60 runs timed out (8 with the images with the rest, 4 on their own) and are not counted;
why is not known.

Typing ahead ([PROTOCOL.md](PROTOCOL.md#typing-ahead)), 2026-12-26: time from a key press in a text
field to its letter on the viewer's screen, over 5 rounds. None of the letters was guessed wrong, and
a run sends 2 to 4 KB more.

| Profile | Median, the page's letters | Median, typing ahead | Slowest 1 in 20, the page's | Slowest 1 in 20, ahead |
|---|---:|---:|---:|---:|
| `good` | 56 ms | 22 ms | 62 ms | 25 ms |
| `mobile` | 106 ms | 21 ms | 189 ms | 26 ms |
| `poor` | 239 ms | 21 ms | 437 ms | 26 ms |
| `distant` | 273 ms | 21 ms | 290 ms | 23 ms |

4 of the 20 runs on `mobile` and `poor` failed or had a link that ran late, and are not counted.
