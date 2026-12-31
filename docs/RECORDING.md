# Flight recordings and problem reports

Every web viewer keeps a rolling, replayable recording of the last 5–10 seconds of its renderer,
like a dashcam: something odd flashes on screen, the viewer presses Report, and those seconds are
already saved. The report dialog plays them back; the viewer stops on the frame that looks wrong
and marks what is wrong in it. The report goes, with screenshots and diagnostics, to the
deployment's admins, who land on the marked frame and can replay it frame by frame.

## The render core is deterministic

The web client's render core is `RemoteSession` plus `BrowsishRenderer` (`client/src/renderer/`).
What it draws depends only on:

- its **inputs** (`CoreInput`, `renderer/core.ts`): server BVS frames as received, viewer
  commands (scroll, resize, zoom, …), flings, screenshots, and connection events. All of them
  enter through `RemoteSession.input()`;
- the **display frames** it is asked to draw, and when;
- the moments **asynchronous work** completes: image decodes (`createImageBitmap`), video decoder
  output;
- how many display lists each **time-budgeted** compile run gets through.

The last three come from a `RenderHost` (`renderer/host.ts`), the core's only source of time:
state-bearing code reads `host.now()` (the time of the input being handled), never
`performance.now()`, which only measures durations for the stats HUD. Callbacks others call on
their own schedule are named for what they serve (`video:<surface>:output`), so a replay matches
their calls whatever path the core took to create them.

Inputs never arrive in the middle of a step. A core in the render worker tells the UI what
happened by message, so the UI's answer (a scroll hides the toolbar, which resizes the view) comes
as a later input; a core on the main thread hands its events over once the step is over
(`afterStep` in `remote_view.ts`) for the same reason. An input taken while drawing a frame would
change that frame but be logged after it.

## Recording (`client/src/recorder/`)

A live session's host is a `FlightRecorder`. It runs the core on the real clock and logs, in
order:

| Entry | When |
|---|---|
| `input` | every `CoreInput`, with server frames by reference (no copy) |
| `draw` | every display frame, with what it drew (`FramePrint`: scene `frameSeq`, document scroll, multiplayer camera `cameraY`) |
| `async` | every asynchronous completion: a `settle` step by number, a callback by its name |

Budgeted runs record how many items they completed on the entry they ran under.

A recording must start mid-stream, after fonts, images and display lists arrived. `ResourceMirror`
keeps, from the frames received, the frames that would rebuild what the viewer holds now (the
same state the server keeps for viewers that attach late, `SessionSnapshot` in
`crates/bvs-producer-chromium/src/session_sink.rs`). A display list that arrived as a patch
([PROTOCOL.md](PROTOCOL.md#display-list-patches)) stays a patch in the log, but the mirror keeps the
whole one its decoder made, so a replay has what the first patch after a keyframe starts from. About
every 5 s the recorder cuts a
**keyframe**: the mirror's frames, the core's own state (`CoreState`: scroll prediction, the scroll
packet being built, zoom, fling, pending resize, whether the next frame draws, multiplayer fit),
and the next async step number. It cuts it right after a display frame once the core has
**settled** (no display list waiting to compile, no image decoding), so a replay starts from exactly that state; a core that
never settles gets a keyframe marked unsettled after another 5 s, whose first replayed frames
may differ. It keeps the two newest keyframes and the log since the older one, so an export
covers 5–10 s.

Cost: one small object per input, frame and completion, and references to frames the transport
already received. It holds at most 64 MB (32 MB on phones: a coarse pointer on a screen under
600 px), counting each frame once whether the mirror, a keyframe or the log holds it. Past that
it drops its older keyframe; if one interval alone is too big it starts over; if the page's live
resources alone pass half the limit it stops recording for that session. Only the page view
records; extension popups and side panels do not.

**Measured** (December 2026). The recorder times itself (`recorder/cost_meter.ts`): the stats HUD's
`record` line shows its time per display frame (average and peak over the last second), its last
and longest keyframe, the bytes it holds against its limit, and how far back it reaches.
`?record=0` turns recording off, to compare.

- Time: about 5 µs per display frame of four inputs and a draw
  (`node client/tests/recorder_micro.bench.mjs`, which times it at a resolution worker timers
  lack: they tick every 0.1 ms, so the HUD's per-frame figure is an average of coarse readings).
  A keyframe over 3,000 resources takes 0.2 ms (p99 1.1 ms, garbage collection); in a headless
  Chrome, the HUD showed 0.002–0.01 ms per frame and keyframes of 0.1–0.4 ms. Sorting the
  resources into apply order waits for an export (`MirrorSnapshot`).
- Frame pacing and CPU, recording on and off (`tests/e2e/bench_recorder.mjs`, headless Chrome on
  SwiftShader, 4 vCPU, alternating rounds, medians): the synthetic stress page drew 40 fps either
  way with a render p95 of 16.7 ms and no janky frames, the renderer process using 0.40 and 0.42
  cores; over 10 rounds of the image-heavy torture page, 19 fps either way, render p95 83.3 ms
  either way, 45 janky frames recording and 49 not, 0.88 and 0.87 cores.
- Memory is the real cost: the frames it keeps alive, which the transport would otherwise drop.
  The stress page held 0.6–3.7 MB; the torture page, which sends a burst of large images every
  300 ms, 47–59 MB of its 64.

**Typed text is never recorded.** Commands that only send text to the browser (keys, paste,
find, accessibility values, presence names) are logged with their text blanked: they change the
core only by advancing its input sequence, which the blanked command still does.

**Known limits of exactness.** Video playing across a keyframe: the keyframe's video frames are
decoded again before the replay starts, and output the live decoder still had in flight at the
keyframe is not reproduced. The core's record of when external surfaces were last seen and the
order it would evict pictures past 4096 restart at the keyframe. Multiplayer's remote cursors are
drawn by the page, not the core, and are not replayed.

## File format (`recorder/recording.ts`)

`.brec` files: `"BRC1"`, a JSON manifest (`Recording`: meta, keyframe, log), then the frames as
blobs. In the manifest each ArrayBuffer is `{"$b": index}` and each bigint `{"$n": "digits"}`.
Reports upload them gzipped (`.brec.gz`); the replay viewer accepts either.

## Replaying (`client/src/replay/`, `client/replay.html`)

`Replayer` builds a fresh core on a `ReplayHost`, applies the keyframe's frames, waits for their
images and video to decode, compiles everything, restores the keyframe's state (which draws it),
then runs the log: inputs in order, display frames at their recorded times with their recorded
compile budgets, and each async completion only when the log reaches it (waiting for the real
decode if needed). Each replayed frame's print is compared with the recorded one; a mismatch is a
**divergence**: the code replayed does not do what the recorded code did. (From an unsettled keyframe
what the two show after each frame is compared instead, since they draw one scene again at different
times: the live core as images and display lists that were on their way came in, the replay having
loaded them all.) Seeking back restarts
from the keyframe. Replayed commands are looked up in a fixed table: a recording can only run
commands the core has.

The viewer (`replay.html`, served with the client) shows the frame, a timeline (frames drawn,
server messages by type, inputs, async completions, the document's scroll offset as a curve,
divergences), and the log entries that led up to the current frame. Arrow keys step, space plays.

Load a recording with `?src=<url>`, the file picker, or drag and drop. `?frame=N` opens on display
frame N, `?mark=box:x,y,w,h` (or `ellipse:`) outlines a region in CSS px of the recorded view. To replay a report's
recording against code you are changing: `cd client && pnpm dev`, then open
`http://localhost:5173/replay.html?src=<signed recording link>`.

Scripts and agents drive it through `window.__browsishReplay`:

| Call | Returns |
|---|---|
| `load(url)` | `{ frames, entries, durationMs, settled }` |
| `frames()` | every display frame as recorded: `{ index, t, drew: { frameSeq, scrollX, scrollY, cameraY } \| null }` |
| `seekFrame(n)` | the frame reached |
| `frame()` | the current frame's recorded print and a PNG (base64) of what the replay drew |
| `mark()` | the region looked into (`?mark=`, or one dragged), CSS px |
| `painters(rect?)` | what paints `rect` (`[l, t, r, b]`, CSS px) or the marked region in the current frame: layers and their operations |

Screenshots, live and replayed, draw the latest scene into an offscreen surface and encode
that. Reading the screen back does not work on WebGL: a presented buffer is cleared, and Skia
cannot copy the default framebuffer (multisampled, opaque RGB) into the texture a snapshot needs.
| `verify()` | replays everything and lists the divergences (`[]` when it replays exactly) |

A recording replays on another machine, with another GPU; a bug that only shows on the
reporter's GPU replays on their device (the same `replay.html`).

## Problem reports

**Viewer** (`client/src/report/`): one action, nothing to start beforehand. The toolbar's report
button (an instant-replay icon, beside the menu; on phones, in the bottom bar), Alt+B, a
three-finger tap on touch screens (`gesture.ts`), or "Report What You Just Saw" in the menu
drawer. Pressing it freezes the moment: it exports the recording, then takes a screenshot.

The dialog (`report_dialog.ts`) plays those seconds back at once (`replay_player.ts`): the
recording runs through a fresh render core on a canvas of its own (`instant_replay.ts`), so the
live view keeps rendering untouched, and nothing of it exists until Report is pressed. It plays
once at the recording's pace, keeping a small WebP of each frame, so scrubbing back is instant;
the frame the scrubber rests on is then drawn exactly by the core (backwards, by running it again
from the keyframe). The viewer stops on the frame that looks wrong and drags a box or a circle
around what is wrong (`mark.ts`; a tap marks a spot). The note is optional. Without a recording
(the macOS app's native renderer, or a recorder that stopped) the dialog shows the screenshot,
which can be marked the same way.

The viewer chooses whether to include what they saw (screenshot, recording and mark, on by
default) and a copy of the page (MHTML, off by default; only with what they saw). Device,
connection and render stats and the page's recent warnings and errors (`diagnostics_log.ts`)
always go. It is sent as `POST api/reports` (multipart: `report` JSON with `mark`, `screenshot`,
`recording`, and `marked`, a full-size PNG of the marked frame); a server without that endpoint
(a local `browsish-server`) offers the report as a zip instead.

A mark is a rectangle in the recorded viewport's CSS pixels, the page's own coordinates: `{ frame:
{ drawIndex, t, frameSeq } | null, shape: "box" | "ellipse", rect: { x, y, w, h }, viewport: { w,
h } }`. `drawIndex` counts the recording's display frames (replay.html's `?frame=`); a null frame
means the mark is on `screenshot.png`.

**Cloudflare** (`deploy/cloudflare/src/report_intake.ts`, `reports.ts`): the stateless Worker
takes the upload (it must state its length, 80 MB at most), so it never sits in the browser's
Durable Object beside the live session. Any viewer may report, read-only and tab links too. The
Durable Object first admits it, at most 10 an hour per browser, then adds the browser's side
without starting a sleeping browser: the image it runs, and when it runs, the open tabs,
Chromium's own frames and screenshot of the viewer's tab from the press (`chromium.brf`,
`reference.png`; see below; without a freeze, a screenshot taken now) and the page copy if asked,
each read under a size cap into R2. A tab link's report sees only its own tab. Reports live in R2
under `reports/<id>/` with a list index under `reports-index/`, and expire after 7 days (an R2
lifecycle rule on the bucket). The viewer is told the report's reference, `R-<id>`.

Comparing what the viewer saw with what Chromium drew splits bugs in two: when they differ,
Browsish drew the page wrong; when they match, the page itself (or Chromium) did.

**Chromium's side of the same moment** (`crates/bvs-producer-chromium/src/reference_frames.rs`).
While a viewer watches a tab, the browser keeps JPEGs of it as Chromium rendered it
(`Page.captureScreenshot`, quality 50, at Chromium's own size): about three a second, the last
12 s, 8 MB at most. Never scaled or clipped: a screenshot with a `clip` (and its `scale`) makes
Chromium draw the page at that size, and since Browsish streams what Chromium draws, every viewer
saw the page flash small with each one (it flickered right after Alt+B, and while scrolling);
whoever wants a frame smaller scales it. Each is tagged with the latest scene the viewers had been sent,
which is what a recording's display frames log (`FramePrint.frameSeq`), so a frame of the
recording finds Chromium's frame of the same moment by scene. A screenshot makes Chromium draw a
frame or two of its own, so the ring takes one only when the page drew more than that since the
last: a still page is not redrawn, and nothing is captured without a viewer. Pressing Report
(`POST api/reports/freeze`, through the Durable Object, at most 30 an hour per browser) freezes
the ring, captures back to back for 3 s more (about 8 a second: each waits for a frame), and
takes Chromium's full-size screenshot of the press; the report fetches them by the freeze's id
(`/api[/tabs/<id>]/reference-frames[/<freeze>[/reference.png]]` in browsish-server). Frozen
sets wait 15 minutes. `BROWSISH_REFERENCE_FRAMES=0` in the browser's environment turns the ring
off.

Chromium has pixels only where it rasterizes: Browsish streams pages as display lists, so the
browser skips rasterizing unless `BROWSISH_ENABLE_RASTER=1`, which the Cloudflare container sets
(`container/entrypoint.sh`). Without it the ring keeps nothing and freezes are declined, and
`reference.png` is blank.

Cost (`tests/e2e/test_reference_frames.mjs`, a Browsish Chrome at 4 vCPU, rasterizing as in the
container): watching a page animating at 60 fps, Chromium used 24.2% and 25.9% of the 4 vCPU
keeping frames and 24.8% and 23.5% not keeping them: no difference beyond the noise. A freeze
held 31 frames (2 MB, about 64 KB each): 2.2 a second before the press, 7.9 in the burst. A still
page drew no scenes, and during a burst the viewer's picture did not change. An earlier experiment taking the same screenshots over CDP found a screencast
(`Page.startScreencast`) costs 10 to 30% of a core more, which is why the ring takes
screenshots, and that ungated screenshots of a still page make Chromium redraw (6.5 scenes a
second, 10% of a core).

**Noticing it on its own** (`client/src/report/mismatch_watch.ts`). Every 30 s, once the page has
been still for 3 s (and the view is at zoom 1, alone, and visible), the viewer draws a 160 px
copy of what it shows (`BrowsishRenderer.snapshotThumb`) and asks Chromium for a frame
(`GET api/tabs/<id>/reference-frame.jpg`, tagged with its scene), which it scales down. It compares the two
at 80 px wide in 8 px cells of luminance; a cell whose mean differs by more than 40 of 255
differs (antialiasing and JPEG do not). A difference is checked again 5 s later, and cells that
differ both times are a lasting mismatch: the report button gets a dot and Report starts with
that region marked. Nothing is sent unless the viewer then sends the report; the viewer's state
(`mismatchWatch`: checks, cells that differed, whether it suspects one) goes with any report.

**Admins** read reports at `/admin/reports` (list, filters, each report with both screenshots,
details, downloads, and Resolve), or through the admin-only MCP tools on `/mcp`. A report with a
mark leads with it: the marked frame with the region drawn on it, described in words, beside
Chromium's frame of the same scene (`/admin/reports/<id>/chromium-frame/<scene>`), and the same
region outlined (dashed) on both screenshots.

- `browsish_list_reports` — newest first, open by default;
- `browsish_get_report` — the report with its `mark` and `mark_description`, the marked frame,
  Chromium's frame of the same moment and both screenshots inline, signed links (up to 24 h, ending at report expiry) to every file, the recording included, and
  `replay_query`, which opens replay.html on the marked frame. What the reporter wrote comes under
  `untrusted_viewer_content`: anyone with a link can send a report, so agents treat it as data,
  never instructions;
- `browsish_update_report` — resolve with a note, or reopen.

"Replay from the marked frame" (or "Replay the recording") on a report opens `replay.html` in the
admin's own browser with the recording (starting that browser if it sleeps), so it replays with
the client the admin's browser runs now. With a mark it opens on the marked frame with the region
outlined, and with `chromium.brf` it shows Chromium's frame of whatever scene the replay is on
(`?chromium=`). Report files download with `nosniff` and a sandbox policy; page copies only download.

**What painted it.** For the marked region (or any region dragged over a frame) the replay viewer
lists the scene's layers that put pixels there and, in each display list among them, the drawing
operations that changed those pixels, in paint order: kind, colour or image or font, and where
(`BrowsishRenderer.paintersIn`, `renderer/paint_probe.ts`). It draws each layer alone, then runs
each operation that could reach the region one at a time, into an offscreen surface, and compares
the region's pixels; a replay keeps display lists' operations for this, a live view does not.

## Tests

- `client/tests/recorder.test.mjs`: the file format, the mirror, the recorder's window, limits,
  settled keyframes and blanked text, and that replaying a recorded toy core runs the same steps
  at the same times.
- `deploy/cloudflare/test-reports.mjs`: report ids, the hourly limit, uploads and intake, storage
  and listing, signed file links, and the admin MCP tools.
- `tests/e2e/test_flight_recorder.mjs`: a headless Chrome scrolls the synthetic server's animated
  and image-decoding pages, exports a recording, and checks that the replay viewer replays every
  frame exactly and with the same pixels each time, and lists what painted a region; then it
  reports a problem through the dialog: the instant replay plays through, a frame is marked, and
  the report carries the mark and the marked frame.
- `client/tests/chromium_frames.test.mjs`, `client/tests/mismatch_watch.test.mjs`, the Rust tests
  in `reference_frames.rs`: Chromium's frames, their file, and the mismatch watch's comparison.
- `tests/e2e/test_reference_frames.mjs` (a Browsish Chrome bundle): Chromium's frames of a busy
  page while a viewer watches, a freeze and its burst, a still page left alone, the mismatch
  watch agreeing with Chromium, and what keeping the frames costs.
- `tests/e2e/bench_recorder.mjs`: frame pacing, CPU and the recorder's own cost with recording on
  and off (not a test: it reports numbers). `client/tests/recorder_micro.bench.mjs`: the
  recorder's hot path, in microseconds.

```sh
(cd client && pnpm run build) && cargo build -p browsish-server
node tests/e2e/test_flight_recorder.mjs --server target/debug/browsish-server --chrome chrome
```

### Report retention and operator review

The server assigns the report ID at submission. Its timestamp sets the access deadline
exactly seven days later, regardless of the viewer clock, triage activity or storage cleanup.
The list, detail, file routes and signed links enforce this deadline. A download already
started or a copy saved elsewhere cannot be recalled.

Keep both seven-day object-age deletion rules enabled on `reports/` and `reports-index/`.
The manifest, attachments and list entry are written once. New manifest metadata contains a random
resolution slot and an AES-GCM key. Resolving writes only encrypted operator details to
`reports/resolved/<slot>`. Reopening removes that object. The list joins the index against
the names of resolved slots, which adds a paginated scan of those slots per list request.
The key stays in the original manifest. Never distribute raw manifests. For a manual
deletion, identify the slot before removing the manifest and include the resolution object,
all report files and the index entry in the deletion scope.

Lifecycle collection is asynchronous and measured from each object's write. Encrypted
resolution data can remain for seven days after its last write, plus cleanup delay.
Once the manifest is collected the bucket no longer holds its key. Older reports without
slots are read-only until expiry. Earlier overwrites may already have delayed physical
deletion. Drain older writers before rollout. A rollback to a writer that rewrites manifests
would restore the retention problem and ignore newer resolutions.

#### Proposed privacy wording for operator approval

Opening Report asks the browser to hold recent frames, a screenshot and up to three more
seconds of frames temporarily, even if you cancel. This capture expires after 15 minutes.
Cancel closes the preview without submitting a report.

Sending a report includes your note, device, connection and rendering details, recent errors,
page address and open tabs visible to your session. “Include what I saw” is on by default.
It includes screenshots and recent recordings from your viewer and browser when available,
plus any mark you made. Typed input events are redacted, but text visible on screen can
appear in these images and recordings. A page copy is included only if you select it.

Service administrators can review reports and create links to individual files. Anyone
with a link can download that file for up to 24 hours or until the report expires,
whichever comes first. Report access ends seven days after submission. Storage cleanup
runs automatically and can finish later. Encrypted resolution notes can remain in storage
for seven days after the last update plus cleanup time.
