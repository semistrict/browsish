import assert from "node:assert/strict";
import test from "node:test";
import {
  decodeServerMessage,
  encodeMultiplayerScroll,
  encodePresenceUpdate,
} from "../src/bvs/codec.ts";
import {
  PEER_FLAG_CURSOR_VISIBLE,
  PEER_FLAG_READ_ONLY,
  PEER_FLAG_TAB_LINK,
  PEER_FLAG_TYPING,
  SEAT_SPECTATOR,
} from "../src/bvs/types.ts";
import {
  argbToCssHex,
  computeOneToOneZoom,
  computeTabShareInfo,
  emptyDocHeightState,
  peerInitials,
  peersOnTab,
  reconcileDocumentContentHeight,
  visibleRemotePeers,
} from "../src/multiplayer.ts";
import {
  computeMultiplayerSceneFit,
  scenePointToView,
  viewPointToScene,
} from "../src/renderer/viewport.ts";

test("argbToCssHex and peerInitials format seat colors and labels cleanly", () => {
  assert.equal(argbToCssHex(0xff38bdf8), "#38bdf8");
  assert.equal(argbToCssHex(0xfffb7185), "#fb7185");
  assert.equal(peerInitials("Player 1", 0), "P1");
  assert.equal(peerInitials("Alice Smith", 1), "AS");
  assert.equal(peerInitials("Ramon", 0), "RA");
  assert.equal(peerInitials("", SEAT_SPECTATOR), "V");
});

test("computeOneToOneZoom returns native 1:1 zoom based on shared width without squishing tall scrolled scenes", () => {
  // Exact match: 1x
  assert.equal(computeOneToOneZoom(1440, 900, 1440, 900), 1);
  // Local screen 1280x720 viewing a 1920x4800 tall scrolled scene -> width scale is 2/3, 1:1 zoom is 1.5x
  assert.ok(Math.abs(computeOneToOneZoom(1280, 720, 1920, 4800) - 1.5) < 1e-4);
  // Same width (1440), taller scrolled scene (5600) -> stays crisp 1x (no vertical squishing!)
  assert.equal(computeOneToOneZoom(1440, 900, 1440, 5600), 1);
});

test("computeMultiplayerSceneFit fits width and pans independently by scrollY", () => {
  const fit = computeMultiplayerSceneFit(1200, 800, 1500, 4800, 2000);
  assert.ok(Math.abs(fit.scale - 0.8) < 1e-6);
  assert.equal(fit.offsetX, 0);
  assert.ok(Math.abs(fit.offsetY - -1600) < 1e-6);
  assert.equal(fit.letterboxed, false);

  const zoom = { scale: 1, panX: 0, panY: 0 };
  const scenePt = viewPointToScene(zoom, fit, 400, 240);
  assert.ok(Math.abs(scenePt.x - 500) < 1e-4);
  assert.ok(Math.abs(scenePt.y - 2300) < 1e-4);
  const back = scenePointToView(zoom, fit, scenePt.x, scenePt.y);
  assert.ok(Math.abs(back.x - 400) < 1e-4);
  assert.ok(Math.abs(back.y - 240) < 1e-4);
});

test("visibleRemotePeers filters self, spectators, hidden cursors, and other tabs", () => {
  const peers = visibleRemotePeers(
    {
      selfPeerId: 1,
      maxSeats: 4,
      sharedViewportW: 1920,
      sharedViewportH: 1080,
      peers: [
        {
          peerId: 1,
          seat: 0,
          color: 0xff38bdf8,
          name: "Me",
          tabId: 1,
          viewportW: 1440,
          viewportH: 900,
          scrollY: 0,
          cursorX: 100,
          cursorY: 100,
          cursorKind: 0,
          buttons: 0,
          flags: PEER_FLAG_CURSOR_VISIBLE,
          clickSeq: 0,
        },
        {
          peerId: 2,
          seat: 1,
          color: 0xfffb7185,
          name: "Player 2",
          tabId: 1,
          viewportW: 1920,
          viewportH: 1080,
          scrollY: 1200,
          cursorX: 400,
          cursorY: 300,
          cursorKind: 1,
          buttons: 1,
          flags: PEER_FLAG_CURSOR_VISIBLE | PEER_FLAG_TYPING,
          clickSeq: 2,
        },
        {
          peerId: 3,
          seat: 2,
          color: 0xff34d399,
          name: "Hidden",
          tabId: 1,
          viewportW: 1280,
          viewportH: 800,
          scrollY: 0,
          cursorX: 200,
          cursorY: 200,
          cursorKind: 0,
          buttons: 0,
          flags: 0,
          clickSeq: 0,
        },
        {
          peerId: 4,
          seat: 3,
          color: 0xfffbbf24,
          name: "OtherTab",
          tabId: 2,
          viewportW: 1280,
          viewportH: 800,
          scrollY: 0,
          cursorX: 200,
          cursorY: 200,
          cursorKind: 0,
          buttons: 0,
          flags: PEER_FLAG_CURSOR_VISIBLE,
          clickSeq: 0,
        },
        {
          peerId: 5,
          seat: SEAT_SPECTATOR,
          color: 0xff94a3b8,
          name: "Spectator",
          tabId: 1,
          viewportW: 1280,
          viewportH: 800,
          scrollY: 0,
          cursorX: 200,
          cursorY: 200,
          cursorKind: 0,
          buttons: 0,
          flags: PEER_FLAG_CURSOR_VISIBLE,
          clickSeq: 0,
        },
      ],
    },
    1,
  );
  assert.equal(peers.length, 1);
  assert.equal(peers[0].peerId, 2);
});

test("BVS codec decodes MultiplayerState (0x16) and encodes PresenceUpdate (0x90) and MultiplayerScroll (0x91)", () => {
  const presence = encodePresenceUpdate("Ramon", 0);
  assert.equal(presence[0], 0x56);
  assert.equal(presence[1], 0x42);
  assert.equal(presence[2], 1);
  assert.equal(presence[3], 0x90);

  const mpScroll = encodeMultiplayerScroll(2450.5);
  assert.equal(mpScroll[3], 0x91);
  assert.equal(new DataView(mpScroll.buffer, mpScroll.byteOffset + 10, 4).getFloat32(0, true), 2450.5);

  // Hand-encode a MultiplayerState frame matching Rust's wire format.
  const nameBytes = new TextEncoder().encode("Alice");
  const payloadLen =
    4 + 1 + 4 + 4 + 2 + (4 + 1 + 4 + 2 + nameBytes.length + 4 + 4 + 4 + 4 + 4 + 4 + 1 + 1 + 1 + 4);
  const buf = new Uint8Array(10 + payloadLen);
  const dv = new DataView(buf.buffer);
  dv.setUint16(0, 0x4256, true);
  buf[2] = 1;
  buf[3] = 0x16;
  dv.setUint16(4, 0, true);
  dv.setUint32(6, payloadLen, true);
  let off = 10;
  dv.setUint32(off, 1, true); off += 4; // selfPeerId
  buf[off++] = 4; // maxSeats
  dv.setFloat32(off, 1920, true); off += 4;
  dv.setFloat32(off, 3600, true); off += 4;
  dv.setUint16(off, 1, true); off += 2; // peers.len
  dv.setUint32(off, 2, true); off += 4; // peerId
  buf[off++] = 1; // seat
  dv.setUint32(off, 0xfffb7185, true); off += 4;
  dv.setUint16(off, nameBytes.length, true); off += 2;
  buf.set(nameBytes, off); off += nameBytes.length;
  dv.setUint32(off, 1, true); off += 4; // tabId
  dv.setFloat32(off, 1920, true); off += 4;
  dv.setFloat32(off, 1080, true); off += 4;
  dv.setFloat32(off, 2150.5, true); off += 4; // scrollY
  dv.setFloat32(off, 512.5, true); off += 4;
  dv.setFloat32(off, 256.25, true); off += 4;
  buf[off++] = 1; // cursorKind
  buf[off++] = 1; // buttons
  buf[off++] = PEER_FLAG_CURSOR_VISIBLE | PEER_FLAG_TYPING;
  dv.setUint32(off, 5, true); off += 4;

  const decoded = decodeServerMessage(buf);
  assert.equal(decoded.kind, "MultiplayerState");
  assert.equal(decoded.selfPeerId, 1);
  assert.equal(decoded.maxSeats, 4);
  assert.equal(decoded.sharedViewportW, 1920);
  assert.equal(decoded.sharedViewportH, 3600);
  assert.equal(decoded.peers.length, 1);
  assert.equal(decoded.peers[0].name, "Alice");
  assert.equal(decoded.peers[0].scrollY, 2150.5);
  assert.equal(decoded.peers[0].cursorX, 512.5);
  assert.equal(decoded.peers[0].cursorY, 256.25);
  assert.equal(decoded.peers[0].clickSeq, 5);
});

test("reconcileDocumentContentHeight prevents infinite scroll feedback loops on finite and 100vh pages", () => {
  // Hacker News (1480px) at base viewport 817px
  let st = emptyDocHeightState();
  st = reconcileDocumentContentHeight(st, 817, 1480, true);
  assert.equal(st.docH, 1480);

  // Even if virtual Chrome grows to 2000px and CSSOM reports contentH=2000,
  // docH stays anchored at 1480px instead of inflating maxScrollY into blank space.
  st = reconcileDocumentContentHeight(st, 2000, 2000, true);
  assert.equal(st.docH, 1480);

  // Genuine dynamic content growth while viewport is stable (infinite scroll 2000 -> 3600)
  st = reconcileDocumentContentHeight(st, 2000, 3600, true);
  assert.equal(st.docH, 3600);

  // 100vh-coupled stretch right after viewport growth (dv=+1600, dc=+1600 -> 5200) is ignored
  st = reconcileDocumentContentHeight(st, 3600, 5200, true);
  assert.equal(st.docH, 3600);
});

test("computeTabShareInfo highlights tabs with live peers or active share links", () => {
  const emptyLinks = new Map();
  const basePeer = {
    color: 0xff38bdf8,
    viewportW: 1280,
    viewportH: 800,
    scrollY: 0,
    cursorX: 0,
    cursorY: 0,
    cursorKind: 0,
    buttons: 0,
    clickSeq: 0,
  };
  const mp = {
    selfPeerId: 1,
    maxSeats: 4,
    sharedViewportW: 1280,
    sharedViewportH: 800,
    peers: [
      { ...basePeer, peerId: 1, seat: 0, name: "Alice", tabId: 1, flags: 0 },
      { ...basePeer, peerId: 2, seat: 1, name: "Bob", tabId: 2, flags: 0 },
      { ...basePeer, peerId: 3, seat: SEAT_SPECTATOR, name: "Guest", tabId: 2, flags: PEER_FLAG_READ_ONLY },
    ],
  };

  // Tab 1 has only self and no share link -> not shared.
  const t1 = computeTabShareInfo(1, 1, 3, mp, emptyLinks);
  assert.equal(t1.shared, false);

  // Tab 2 has 2 live peers (Bob + Guest) even while Alice is viewing Tab 1.
  const t2 = computeTabShareInfo(2, 1, 3, mp, emptyLinks);
  assert.equal(t2.shared, true);
  assert.equal(t2.live, true);
  assert.equal(t2.canControl, true);
  assert.equal(t2.label, "Shared · 2");
  assert.match(t2.detail, /Bob, Guest/);

  // Tab 3 has no live peers, but has an active site-locked view link.
  const links = new Map([
    [
      3,
      {
        tabId: 3,
        canView: true,
        canControl: false,
        lockedSites: ["ycombinator.com"],
        unlocked: false,
        opened: false,
      },
    ],
  ]);
  const t3 = computeTabShareInfo(3, 1, 3, mp, links);
  assert.equal(t3.shared, true);
  assert.equal(t3.live, false);
  assert.equal(t3.canControl, false);
  assert.equal(t3.label, "Shared");
  assert.match(t3.detail, /View link active \(locked to ycombinator\.com\)/);
});

test("peersOnTab and computeTabShareInfo isolate tab-link peers and ignore whole-browser peers on unshared tabs", () => {
  const emptyLinks = new Map();
  const basePeer = {
    color: 0xff38bdf8,
    viewportW: 1280,
    viewportH: 800,
    scrollY: 0,
    cursorX: 0,
    cursorY: 0,
    cursorKind: 0,
    buttons: 0,
    clickSeq: 0,
  };

  // Owner is on Tab 2 (GitHub); a tab-link viewer is on Tab 1 (Hacker News).
  const tabLinkMp = {
    selfPeerId: 1,
    maxSeats: 4,
    sharedViewportW: 1280,
    sharedViewportH: 800,
    peers: [
      { ...basePeer, peerId: 1, seat: 0, name: "Ramon", tabId: 2, flags: 0 },
      { ...basePeer, peerId: 2, seat: 1, name: "Ramon", tabId: 1, flags: PEER_FLAG_TAB_LINK },
    ],
  };

  // On Tab 2 (unshared), only self is present -> multiplayer pill must stay hidden.
  assert.deepEqual(
    peersOnTab(tabLinkMp, 2).map((p) => p.peerId),
    [1],
  );
  // On Tab 1 (shared), both self and the tab-link viewer are shown.
  assert.deepEqual(
    peersOnTab(tabLinkMp, 1).map((p) => p.peerId),
    [1, 2],
  );

  // Sidebar highlights Tab 1 (shared) and leaves Tab 2 unshared.
  assert.equal(computeTabShareInfo(1, 2, 2, tabLinkMp, emptyLinks).shared, true);
  assert.equal(computeTabShareInfo(1, 2, 2, tabLinkMp, emptyLinks).live, true);
  assert.equal(computeTabShareInfo(2, 2, 2, tabLinkMp, emptyLinks).shared, false);

  // Even when self switches onto Tab 1, Tab 1 stays highlighted via PEER_FLAG_TAB_LINK.
  assert.equal(computeTabShareInfo(1, 1, 2, tabLinkMp, emptyLinks).shared, true);
  assert.equal(computeTabShareInfo(1, 1, 2, tabLinkMp, emptyLinks).live, true);

  // A second whole-browser connection (e.g. another tab/device of the same browser, without
  // PEER_FLAG_TAB_LINK) follows activeTabId=2, so it must NOT mark Tab 2 as a "Shared tab".
  const wholeBrowserMp = {
    selfPeerId: 1,
    maxSeats: 4,
    sharedViewportW: 1280,
    sharedViewportH: 800,
    peers: [
      { ...basePeer, peerId: 1, seat: 0, name: "Ramon", tabId: 2, flags: 0 },
      { ...basePeer, peerId: 2, seat: 1, name: "Ramon", tabId: 2, flags: 0 },
    ],
  };
  assert.equal(computeTabShareInfo(2, 2, 2, wholeBrowserMp, emptyLinks).shared, false);
  assert.equal(computeTabShareInfo(1, 2, 2, wholeBrowserMp, emptyLinks).shared, false);
  assert.deepEqual(
    peersOnTab(wholeBrowserMp, 2).map((p) => p.peerId),
    [1, 2],
  );

  // Pre-rebuild server compatibility (no PEER_FLAG_TAB_LINK emitted yet):
  // an opened tab share link still reports live when the owner switches onto it,
  // while an unopened link or unshared tab does not turn live from a whole-browser peer.
  const preRebuildMp = {
    selfPeerId: 1,
    maxSeats: 4,
    sharedViewportW: 1280,
    sharedViewportH: 800,
    peers: [
      { ...basePeer, peerId: 1, seat: 0, name: "Ramon", tabId: 1, flags: 0 },
      { ...basePeer, peerId: 2, seat: 1, name: "Guest", tabId: 1, flags: 0 },
    ],
  };
  const openedLinks = new Map([
    [
      1,
      {
        tabId: 1,
        canView: true,
        canControl: false,
        lockedSites: [],
        unlocked: true,
        opened: true,
      },
    ],
  ]);
  const unopenedLinks = new Map([
    [
      1,
      {
        tabId: 1,
        canView: true,
        canControl: false,
        lockedSites: [],
        unlocked: true,
        opened: false,
      },
    ],
  ]);
  assert.equal(computeTabShareInfo(1, 1, 2, preRebuildMp, openedLinks).live, true);
  assert.equal(computeTabShareInfo(1, 1, 2, preRebuildMp, unopenedLinks).live, false);
  assert.equal(computeTabShareInfo(1, 1, 2, preRebuildMp, emptyLinks).shared, false);
});
