import assert from "node:assert/strict";
import test from "node:test";
import { decodeServerMessage, encodePresenceUpdate } from "../src/bvs/codec.ts";
import {
  PEER_FLAG_CURSOR_VISIBLE,
  PEER_FLAG_TYPING,
  SEAT_SPECTATOR,
} from "../src/bvs/types.ts";
import {
  argbToCssHex,
  computeOneToOneZoom,
  peerInitials,
  visibleRemotePeers,
} from "../src/multiplayer.ts";

test("argbToCssHex and peerInitials format seat colors and labels cleanly", () => {
  assert.equal(argbToCssHex(0xff38bdf8), "#38bdf8");
  assert.equal(argbToCssHex(0xfffb7185), "#fb7185");
  assert.equal(peerInitials("Player 1", 0), "P1");
  assert.equal(peerInitials("Alice Smith", 1), "AS");
  assert.equal(peerInitials("Ramon", 0), "RA");
  assert.equal(peerInitials("", SEAT_SPECTATOR), "V");
});

test("computeOneToOneZoom returns native 1:1 zoom when shared envelope exceeds local window", () => {
  // Exact match: 1x
  assert.equal(computeOneToOneZoom(1440, 900, 1440, 900), 1);
  // Local screen 1280x720 viewing a 1920x1080 shared envelope -> fit scale is 2/3, 1:1 zoom is 1.5x
  assert.ok(Math.abs(computeOneToOneZoom(1280, 720, 1920, 1080) - 1.5) < 1e-4);
  // Local screen 1440x900 viewing 1440x1080 -> fit scale is 900/1080, 1:1 zoom is 1.2x
  assert.ok(Math.abs(computeOneToOneZoom(1440, 900, 1440, 1080) - 1.2) < 1e-4);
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

test("BVS codec decodes MultiplayerState (0x16) and encodes PresenceUpdate (0x90)", () => {
  const presence = encodePresenceUpdate("Ramon", 0);
  assert.equal(presence[0], 0x56);
  assert.equal(presence[1], 0x42);
  assert.equal(presence[2], 1);
  assert.equal(presence[3], 0x90);

  // Hand-encode a MultiplayerState frame matching Rust's wire format.
  const nameBytes = new TextEncoder().encode("Alice");
  const payloadLen = 4 + 1 + 4 + 4 + 2 + (4 + 1 + 4 + 2 + nameBytes.length + 4 + 4 + 4 + 4 + 4 + 1 + 1 + 1 + 4);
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
  dv.setFloat32(off, 1080, true); off += 4;
  dv.setUint16(off, 1, true); off += 2; // peers.len
  dv.setUint32(off, 2, true); off += 4; // peerId
  buf[off++] = 1; // seat
  dv.setUint32(off, 0xfffb7185, true); off += 4;
  dv.setUint16(off, nameBytes.length, true); off += 2;
  buf.set(nameBytes, off); off += nameBytes.length;
  dv.setUint32(off, 1, true); off += 4; // tabId
  dv.setFloat32(off, 1920, true); off += 4;
  dv.setFloat32(off, 1080, true); off += 4;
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
  assert.equal(decoded.sharedViewportH, 1080);
  assert.equal(decoded.peers.length, 1);
  assert.equal(decoded.peers[0].name, "Alice");
  assert.equal(decoded.peers[0].cursorX, 512.5);
  assert.equal(decoded.peers[0].cursorY, 256.25);
  assert.equal(decoded.peers[0].clickSeq, 5);
});
