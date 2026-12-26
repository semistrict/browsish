// The frames that would rebuild what a viewer holds right now: every live font, image,
// display list and video surface, plus the latest scene. It mirrors, from the frames the
// client received, what the server keeps for viewers that attach late (`SessionSnapshot` in
// crates/bvs-producer-chromium/src/session_sink.rs), so a recording can start mid-stream.
//
// It holds the frames by reference: the bytes are the ones the transport already received, or for a
// display list that came as a patch, the whole frame its decoder made.

import type { ServerMessage } from "../bvs/types";
import type { BufferRefs } from "./buffer_refs.ts";

/** A video stream keeps at most this many frames since its keyframe, as the server does. */
const MAX_GOP_FRAMES = 120;

/** Apply order of the kinds of state, as the server sends them to a viewer that attaches. */
const Rank = {
  Font: 0,
  Image: 1,
  ExternalTexture: 2,
  DisplayList: 3,
  VideoConfig: 4,
  VideoGop: 5,
  VideoPresent: 6,
  Scene: 7,
  Meta: 8,
  Tabs: 9,
  CursorRegions: 10,
} as const;
type Rank = (typeof Rank)[keyof typeof Rank];

interface Slot {
  rank: Rank;
  /** Within a rank, lower first. Display lists go by descending id: shader children first. */
  order: bigint;
  frames: ArrayBuffer[];
}

/**
 * The mirrored state at one moment, taken cheaply (a keyframe takes one every few seconds,
 * inside a display frame); `MirrorSnapshot.frames` puts it in apply order when it is needed.
 */
export class MirrorSnapshot {
  private readonly slots: readonly Slot[];

  constructor(slots: readonly Slot[]) {
    this.slots = slots;
  }

  /** Every frame held, in no particular order. */
  forEachFrame(fn: (frame: ArrayBuffer) => void): void {
    for (const slot of this.slots) for (const f of slot.frames) fn(f);
  }

  /** The frames that rebuild the mirrored state, in the order to apply them. */
  frames(): ArrayBuffer[] {
    const slots = [...this.slots].sort((a, b) =>
      a.rank !== b.rank ? a.rank - b.rank : a.order < b.order ? -1 : a.order > b.order ? 1 : 0,
    );
    return slots.flatMap((slot) => slot.frames);
  }
}

export class ResourceMirror {
  private readonly slots = new Map<string, Slot>();
  private heldBytes = 0;

  private readonly refs: BufferRefs | null;

  /** `refs` learns of every frame the mirror takes and lets go of. */
  constructor(refs: BufferRefs | null = null) {
    this.refs = refs;
  }

  /** Bytes of the frames held. */
  get bytes(): number {
    return this.heldBytes;
  }

  observe(msg: ServerMessage, frame: ArrayBuffer): void {
    switch (msg.kind) {
      case "DefineFont":
        this.set(`font:${msg.fontId}`, Rank.Font, msg.fontId, frame);
        break;
      case "DefineImage":
        this.set(`image:${msg.imageId}`, Rank.Image, msg.imageId, frame);
        break;
      case "DefineDisplayList":
        this.set(
          `dl:${msg.displayListId}`,
          Rank.DisplayList,
          -msg.displayListId,
          msg.restoredFrame ?? frame,
        );
        break;
      case "EvictResources":
        for (const id of msg.fonts) this.delete(`font:${id}`);
        for (const id of msg.images) this.delete(`image:${id}`);
        for (const id of msg.displayLists) this.delete(`dl:${id}`);
        break;
      case "ConfigureExternalVideo":
        this.dropSurface(msg.surfaceId);
        this.set(`vcfg:${msg.surfaceId}`, Rank.VideoConfig, msg.surfaceId, frame);
        break;
      case "UpdateExternalTexture":
        if (msg.codec < 4) {
          // A still image (raw, JPEG, WebP, PNG): the latest one is the surface's content.
          this.dropSurface(msg.surfaceId);
          this.set(`tex:${msg.surfaceId}`, Rank.ExternalTexture, msg.surfaceId, frame);
        } else if (msg.isKeyframe) {
          this.delete(`tex:${msg.surfaceId}`);
          this.set(`gop:${msg.surfaceId}`, Rank.VideoGop, msg.surfaceId, frame);
        } else {
          const gop = this.slots.get(`gop:${msg.surfaceId}`);
          if (gop && gop.frames.length < MAX_GOP_FRAMES) {
            gop.frames.push(frame);
            this.heldBytes += frame.byteLength;
            this.refs?.retain(frame);
          }
        }
        break;
      case "PresentExternalTexture":
        this.set(`vpres:${msg.surfaceId}`, Rank.VideoPresent, msg.surfaceId, frame);
        break;
      case "SceneFrame":
        this.set("scene", Rank.Scene, 0n, frame);
        break;
      case "PageMeta":
        this.set("meta", Rank.Meta, 0n, frame);
        break;
      case "TabList":
        this.set("tabs", Rank.Tabs, 0n, frame);
        break;
      case "CursorRegions":
        this.set("cursor", Rank.CursorRegions, 0n, frame);
        break;
      default:
        // Transient messages (acks, clipboard, find results, audio) leave no state behind.
        break;
    }
  }

  /** The state now. A video stream's slot grows in place, so it is copied; the rest are replaced. */
  snapshot(): MirrorSnapshot {
    const slots: Slot[] = [];
    for (const slot of this.slots.values()) {
      slots.push(slot.rank === Rank.VideoGop ? { ...slot, frames: slot.frames.slice() } : slot);
    }
    return new MirrorSnapshot(slots);
  }

  /** The frames that rebuild the mirrored state, in the order to apply them. */
  frames(): ArrayBuffer[] {
    return this.snapshot().frames();
  }

  clear(): void {
    for (const slot of this.slots.values()) for (const f of slot.frames) this.refs?.release(f);
    this.slots.clear();
    this.heldBytes = 0;
  }

  private set(key: string, rank: Rank, order: bigint, frame: ArrayBuffer): void {
    this.delete(key);
    this.slots.set(key, { rank, order, frames: [frame] });
    this.heldBytes += frame.byteLength;
    this.refs?.retain(frame);
  }

  private delete(key: string): void {
    const slot = this.slots.get(key);
    if (!slot) return;
    for (const f of slot.frames) {
      this.heldBytes -= f.byteLength;
      this.refs?.release(f);
    }
    this.slots.delete(key);
  }

  /** A surface switched between still images and a video stream: forget what it showed. */
  private dropSurface(surfaceId: bigint): void {
    for (const prefix of ["tex", "vcfg", "gop", "vpres"]) this.delete(`${prefix}:${surfaceId}`);
  }
}
