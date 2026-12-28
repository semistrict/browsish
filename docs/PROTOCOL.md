# BVS v1 — Browsish Vector Stream Protocol

All multi-byte integers and IEEE-754 floats are **little-endian**.
All strings are UTF-8 encoded as `u16 byte_len` followed by `byte_len` bytes.

## Envelope Frame

| Offset | Type | Field | Description |
|---:|---|---|---|
| 0 | `u16` | `magic` | `0x4256` (`"BV"`) |
| 2 | `u8` | `version` | `1` |
| 3 | `u8` | `msg_type` | Message type discriminant |
| 4 | `u8` | `flags` | Bit 0: zstd compressed payload. Bit 1: the payload is a patch (see [Display list patches](#display-list-patches)) |
| 5 | `u8` | `reserved` | `0` |
| 6 | `u32` | `payload_len` | Payload size in bytes |
| 10 | `[u8]` | `payload` | Message body |

## Server → Client Messages

| Type | Name | Purpose |
|---|---|---|
| `0x01` | `HelloAck` | Session ID, server timestamp, capability bits |
| `0x02` | `DefineFont` | Raw SFNT font bytes (`font_id`, `ttc_index`, variation axes, data) |
| `0x03` | `DefineImage` | Encoded image (`image_id`, PNG/JPEG/WebP/AVIF/RGBA8, width, height, data) |
| `0x04` | `DefineDisplayList` | Retained vector draw ops (`display_list_id`, bounds, `PaintOp` stream) |
| `0x05` | `EvictResources` | Drop unused font/image/display-list IDs from client cache |
| `0x06` | `SceneFrame` | Lightweight compositor tree (`frame_seq`, `ack_input_seq`, `ScrollNode[]`, `LayerQuad[]`) |
| `0x07` | `PageMeta` | URL, title, cursor shape, navigation state |
| `0x09` | `TabList` | Active tab id + targets (`tab_id u32`, `kind u8`, title, URL, loading, favicon, owning extension id). `kind`: 0 tab, 1 extension popup, 2 extension side panel, 3 offscreen document. The active target is always a tab; clients show only tabs in the tab strip and draw popups and side panels next to the page over their own connections (see below) |
| `0x16` | `MultiplayerState` | Live multiplayer roster (up to 4 active seats + spectators), shared envelope viewport (`max(w) × max(h + scroll_y)`), and each peer's seat, color, display name, viewport, independent scroll offset (`scroll_y`), live cursor position/shape, buttons, typing flag, and click pulse sequence |
| `0x19` | `DefineAlphabet` | How printable ASCII looks in a font at a size, with `typing=1` (see [Typing ahead](#typing-ahead)) |

## Display list patches

A page repaints a layer by defining its display list again, mostly as it was. A client that connects
with `patches=1` in its `/ws` URL is sent a `DefineDisplayList` it holds an older version of as a
patch (envelope flag bit 1), unless the whole frame is no larger:

| Type | Field | Description |
|---|---|---|
| `u64` | `display_list_id` | |
| `u32` | `base_checksum` | FNV-1a of the uncompressed payload the patch starts from |
| `u32` | `payload_len` | Size of the uncompressed payload it makes |
| `[u8]` | `difference` | A zstd frame of the new payload, compressed with the old one as its prefix |

It starts from the version last sent on the connection, across tab switches, until `EvictResources`
names the display list. The connection's decoder puts the whole message together again, and the client
reconnects if `base_checksum` is not that of the version it holds. Past the decoder only recordings
know of patches: they keep the frames as they came ([RECORDING.md](RECORDING.md)). Patches need one
ordered stream, so WebTransport does not carry them. Code: `crates/bvs-proto/src/patch.rs`,
`client/src/bvs/patch.ts`.

## Image stream

On a slow link a picture must not hold up what the viewer types. A client that connects with
`images=<key>` in its `/ws` URL, a random string of 16 to 64 letters and digits, opens
`GET /image-stream?key=<key>` next to it once the server has said something. The images of that
connection then come there, as `[len: u32][envelope]` frames, where a length of 0 only says that the
stream is alive (one comes at the start, then every 20 s).

`DefineImage` and the `EvictResources` of images both take the stream: an image's id is a hash of its
content, so one that is evicted and drawn again has the same id, and the messages must keep their
order. (WebTransport does the same with its image lane.) An image evicted before it was sent never is.

If the client opens no stream within 10 s, its images go on the WebSocket, and a request for the
stream gets a 404 (as from a server that knows no such stream). If a stream breaks, the client
reconnects, and without `images` if nothing ever came through it. Only one request gets the stream: a
repeated one (browsers and proxies repeat a GET that broke early) gets a 409, since the first took
images with it, and the client reconnects too. The stream ends with its
WebSocket. Code: `crates/browsish-server/src/image_lane.rs`, `client/src/transport/ws.ts`.

## PaintOp Opcodes (inside `DefineDisplayList`)

| Op | Name | Summary |
|---|---|---|
| `0x01` | `Save` | Push canvas state |
| `0x02` | `Restore` | Pop canvas state |
| `0x03` | `SaveLayer` | Offscreen layer with optional bounds, alpha, blend mode, blur sigma |
| `0x04` | `Translate` | `dx, dy` |
| `0x05` | `Scale` | `sx, sy` |
| `0x06` | `ConcatMatrix` | 2D affine 6-element matrix |
| `0x07` | `ClipRect` | Clip to axis-aligned rect |
| `0x08` | `ClipRRect` | Clip to rounded rect |
| `0x10` | `DrawRect` | Fill/stroke rect with `Paint` |
| `0x11` | `DrawRRect` | Fill/stroke rounded rect with `Paint` |
| `0x12` | `DrawCircle` | Fill/stroke circle with `Paint` |
| `0x13` | `DrawLine` | Stroke line with `Paint` |
| `0x14` | `DrawPath` | Move/Line/Quad/Cubic/Close path with `Paint` |
| `0x15` | `DrawImageRect` | Blit cached `image_id` from `src` to `dst` |
| `0x16` | `DrawGlyphs` | Draw HarfBuzz-shaped glyph IDs + exact `(x, y)` positions with cached `font_id` |
| `0x17` | `DrawText` | Draw UTF-8 string with cached `font_id` (convenience op for synth/CDP producers) |

## Client → Server Messages

| Type | Name | Purpose |
|---|---|---|
| `0x80` | `ClientHello` | Initial viewport size, DPR, client name |
| `0x81` | `ViewportResize` | Updated logical viewport size and DPR |
| `0x82` | `Navigate` | Navigate active tab to URL |
| `0x83` | `PointerEvent` | Mouse move/down/up (`seq`, button, x, y, modifiers) |
| `0x84` | `ScrollEvent` | Scroll delta + client's predicted scroll offset (`seq`, `scroll_id`, deltas, predicted) |
| `0x85` | `KeyEvent` | Key down/up (`seq`, modifiers, code, key, text) |
| `0x86` | `NavAction` | Back / Forward / Reload |
| `0x8f` | `MediaFeedback` | Viewer downlink in kbps (u32), supported codecs (u8), surface requesting a keyframe (u64) |
| `0x90` | `PresenceUpdate` | Optional display name update and cursor visibility (`0` hidden, `1` visible, `2` unchanged) |
| `0x91` | `MultiplayerScroll` | Viewer's independent vertical scroll offset (`scroll_y f32`) in multiplayer mode so virtual Chrome extends height to cover every viewer |

## Optimistic Local Scroll & Reconciliation

Each `ScrollEvent` carries a monotonically increasing `seq` and the client's `predicted_x / predicted_y`.
The client immediately updates its local predicted scroll offset and re-composites cached `SkPicture` layers at 120fps.

The client moves the scroller Chromium will move. The server hands each `ScrollEvent` to Chromium as a DevTools wheel event, which Chromium treats as a scroll gesture of its own: it latches onto one scroller, the innermost under the pointer that can move by the event's delta on either axis (stopping at the viewport), and only that scroller moves; what it cannot take is dropped, not passed to its parent (cc's `InputHandler::FindNodeToLatch` and `ScrollLatchedScroller`). So a mostly vertical wheel with a pixel of sideways delta over a carousel that can scroll that way moves the carousel, not the page. The clients follow the same rule (`ScrollPredictor.latchFor` in `client/src/renderer/scroll.ts`; `latch_for` in `crates/browsish-native-core/src/scroll.rs` for the macOS and iOS apps). They coalesce 60-120Hz deltas into ~30Hz `ScrollEvent`s, which Chromium judges by their summed delta, so a delta that would make Chromium pick another scroller for the packet starts a packet of its own (`ScrollWire`).

To choose as Chromium does, a client needs what Chromium knows of each scroller: `SceneFrame` ends, after its sticky table, with a scroll input table, one byte per scroll node (`ScrollInput`): bit 0 the user may scroll it horizontally, bit 1 vertically, bit 2 it is the inner (pinch-zoom) viewport, bit 3 the outer viewport (the document's scroller), bits 4-5 and 6-7 its `overscroll-behavior` on x and y (0 auto, 1 contain, 2 none; contain and none keep an event it cannot take from going on to its parent, so Chromium latches it there and nothing moves). A decoder that does not know the table stops after the sticky table, which is written (empty, if need be) whenever the scroll input table follows. Without the table (older browsers), clients take a scroller to scroll on each axis it overflows, and the viewport to be the largest top-level scroller at the view's corner.

Touch drags are railed as in Chrome on a phone (`client/src/renderer/scroll_rails.ts`, a port of Chromium's `SnapScrollController`): a drag that sets out clearly vertical (or horizontal) drops its other axis, fling included, until it strays a channel's width off that axis, so a vertical swipe over a carousel scrolls the page.

Every `SceneFrame` carries `ack_input_seq` plus the server's authoritative `scroll_x / scroll_y`. The server acknowledges a `ScrollEvent` once Chromium has taken it, just before Chromium's compositor scrolls, so the scene drawn next may not show it yet; and a scroll that moves nothing (the page cancelled it) draws nothing, so when no scene follows within 50 ms the server sends the latest scene again to carry the acknowledgement (`SCROLL_ACK_WITHOUT_SCENE_MS`).
- While `frame.ack_input_seq < latest_local_scroll_seq`, or for 120 ms after the client last scrolled, the client keeps its local predicted scroll offset (preventing snap-back jitter on high-RTT links).
- Once `frame.ack_input_seq >= latest_local_scroll_seq` and the client has stopped scrolling, it reconciles directly to the server's authoritative offset.
- Mid-gesture, it watches for Chromium going its own way (the page cancels the wheel, snaps, or scrolls itself): each packet sent says where it should leave the scroller it moves, and when a scene that acknowledges it finds the scroller more than 48 px and twice the packet's own movement from there, two scenes running, the client shows that scroller where Chromium has it for the rest of the gesture, rather than scrolling on alone and jumping the whole gap when the gesture ends.

## Typing ahead

A key press takes a round trip to show, however little is sent. As with scrolling, the client draws
what it expects at once and lets the page have the last word. The page's real field stays in
Chromium: the client draws letters over it, and never holds a copy of the field. A client asks for
what this takes with `typing=1` on its `/ws` URL.

**What Chromium says.** `SceneFrame` ends, after its scroll input table, with the *text caret* of the
main frame's process: absent unless an `<input>` or `<textarea>` has the focus with the caret at the
end of its text, nothing selected or being composed, and a letter put there would leave the others
where they are and look as it does in the font. So there is none for passwords, centered or
right-to-left text, `text-transform` and the like, nor in `contenteditable` or cross-process frames.

| Field | Description |
|---|---|
| `field_id` | Changes when another field gets the focus |
| `length`, `room` | Length of its text in UTF-16 units, and how many more it takes. Never the text |
| `left`, `x` | Where the text's box starts and where the text ends, in CSS px of the viewport. Chromium draws the caret half its width before `x`, on a whole pixel of that box and then of the page |
| `baseline`, `top`, `bottom` | The line the next letter goes on, and the caret there. (In an empty field it may still be up to a pixel off) |
| `clip` | The box the text shows in. Nothing is drawn past its right edge, where the field scrolls |
| `color`, `caret_color`, `letter_spacing`, `alphabet_id` | How to draw the next letter, and the caret |
| `last_press` | The `seq` of this client's last key press or click that the page had handled |

It is taken on the main thread when a frame is committed, and sent by the compositor with the scene
of that same commit, so the letters and the caret that says they are there arrive together.

`last_press` is exact. The server gives each press to Chromium with a time of its own; Blink notes
the time of the last one it handled, and the server finds in its list of presses which it was.

A scene follows every press, also one that draws nothing (a letter the page refuses): the press has
Blink commit a frame, and the compositor sends the scene of a frame without damage when it is the
first to tell of a press. So the viewer never has to conclude from a wait that nothing will come, and
a page that is slow to draw is only slow.

**`DefineAlphabet`** gives, for one font at one size, the glyph and advance of each printable ASCII
character. It is sent once, before the first scene that names it. The client cannot work this out:
the fonts it gets hold only the glyphs used so far, without a character map. The server adds the
alphabet's glyphs to that font's subset first.

**What the client does** (`client/src/renderer/typing.ts`). It keeps the presses the page has not
handled, and draws what they will do to the field of the latest scene: letters added after its
caret, and letters taken away by Backspace, if the client knows them because its user typed them.
- It draws up to the first press whose effect it cannot know: a click, Enter, Tab, an arrow, a
  shortcut, a paste, a letter that no longer fits. What comes after that one waits for the page to
  handle it, and is then drawn wherever the caret has gone.
- A scene says by `last_press` which presses it shows. They go from the list; if the caret is not
  where they should have left it (by `length`, and by `x` within what kerning can do), the guess was
  wrong, and the page's own text is all that shows. A paste has no `seq`: while one waits, a caret
  that is elsewhere proves nothing wrong.
- After a wrong guess in a field, guesses are made but not shown there until three came true.
- Letters taken away, and the page's caret, are painted over with the column of the page right of
  the caret, where the field is empty. What is drawn ahead goes when the scene that has it has
  compiled, so no frame lacks a letter; it does not show while a scroll is ahead of the server.

Only the viewer who types draws ahead: others see the page. A recording holds no typed text, so a
replay shows none of it either.

## Connections

| Endpoint | Shows | Closes with |
|---|---|---|
| `/ws` (or WebTransport `/wt`) | The active browser tab (`?tab=<id>` picks one), following tab switches. Carries tab management, navigation and the viewport the page connections share. | `4009 browsish:self-nested` when the client is open inside one of the instance's own tabs |
| `/image-stream?key=<key>` | The images of the `/ws` connection that named the key (see [Image stream](#image-stream)) | |
| `/ws/surface?tab=<id>` | One extension popup or side panel, at the size Chrome gives it. Takes input (pointer, scroll, keys, paste, accessibility actions); viewport, navigation and tab messages are ignored. Read-only links get a read-only stream. | `4010 browsish:surface-closed` when the surface closes (or is not open) |
| `/ws/surface?after=<id>` | The next extension popup or side panel to open, from the moment it does: the newest whose id is above `id` (ids only grow, so the highest one open now, or 0). Opened ahead, it spares a viewer the round trips of a new connection. Either form sends `HelloAck`, then a `TabList` of the one surface it shows, then its stream. | the same |
| `/ws` from a tab link (`x-browsish-tab: <boot id>.<tab id>`) | That one tab only, at the browser's own viewport: its tab list holds just that tab, and it ignores requests to resize, create/select/close tabs, choose codecs or force keyframes. The viewer can report its download speed. A read/write tab link navigates to http(s) and about:blank only, and its input is dropped while the tab shows anything else. Surfaces and `/api/*` are refused. | `4012 browsish:tab-closed` when the tab closes, or names a tab of an earlier browser start |

Clients do not reconnect after any of these close codes (`4011 browsish:asleep`, sent when the browser goes to sleep, also stops reconnecting until the viewer wakes it).

On the Cloudflare deployment, every browser WebSocket (viewers, `/api/events`, CDP) can also close with `4011 browsish:asleep`: the browser was put to sleep for lack of use (see "Idle shutdown" in [DEPLOY.md](DEPLOY.md)). Reconnecting would wake it, so clients stay disconnected, say the browser is asleep, and reconnect only when the user wakes it.

`GET /api/activity` reports what that decision rests on: `active_clients` (connected viewers and CDP clients), `last_activity_ms` (anything at all, a viewer's own frames included) and `last_input_ms` (someone using the browser: any client message but `ClientHello`, `ViewportResize` and `MediaFeedback`, a CDP command, a mutating `/api` request other than `POST /api/environment`, or a tab playing audio).

## Media delivery

A viewer times a 192 KiB, uncached `GET /link-probe` through the same edge as its media.
It reports the measured download rate in `MediaFeedback` (0x8f, kbps, zero if unknown).
Read-only and tab-link viewers can report rates. They cannot set codecs or request keyframes.
A keyframe request leaves the last measurement unchanged.

Chromium shares a download limit across the tab and its embedded frames so players timing
their segments can adapt. It uses 88% of the slowest measured rate among viewers of that tab,
leaving room for audio and other traffic. Switching tabs or disconnecting removes the viewer
from the old tab's limit. Without a measurement, Chromium downloads normally.

For reconnects, the producer retains up to 600 packets or 8 MiB from the latest keyframe per
video surface. The final presentation timestamp can arrive before decode finishes. The viewer
keeps advancing to that timestamp even if the player on the page has paused.
