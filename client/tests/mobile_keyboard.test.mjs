import assert from "node:assert/strict";
import test from "node:test";
import { preserveKeyboardFocus, tapsEditor } from "../src/renderer/editable_tap.ts";
import { TouchController } from "../src/renderer/touch.ts";
import { CURSOR_REGION_EDITABLE } from "../src/bvs/types.ts";

test("Google search row includes the leading icon but excludes voice search and overlays", () => {
  const regions = [
    { rect: [20, 226, 380, 278], cursor: 0, flags: 0 },
    { rect: [68, 227, 291, 277], cursor: 2, flags: CURSOR_REGION_EDITABLE },
    { rect: [291, 240, 331, 264], cursor: 1, flags: 0 },
    { rect: [20, 226, 380, 278], cursor: 0, flags: 0 },
  ];
  assert.equal(tapsEditor(regions, 0, 40, 245), true);
  assert.equal(tapsEditor(regions, 1, 180, 245), true);
  assert.equal(tapsEditor(regions, 2, 310, 245), false);
  assert.equal(tapsEditor(regions, 0, 310, 230), false);
  assert.equal(tapsEditor(regions, 3, 40, 245), false);
  regions[1].flags = 0;
  assert.equal(tapsEditor(regions, 0, 40, 245), false);
});

test("zoomed text taps run within the gesture while ordinary double taps reset zoom", (t) => {
  globalThis.window = globalThis;
  t.after(() => delete globalThis.window);
  const canvas = new EventTarget();
  canvas.getBoundingClientRect = () => ({ left: 0, top: 0 });
  const events = [];
  const controller = new TouchController(canvas, {
    isZoomed: () => true,
    isEditableTap: (x) => x < 200,
    onTap: (x, y, count) => events.push(count),
    onResetZoom: () => events.push("reset"),
  });
  t.after(() => controller.destroy());
  function tap(x) {
    for (const type of ["pointerdown", "pointerup"]) {
      canvas.dispatchEvent(Object.assign(new Event(type), {
        pointerId: 1, pointerType: "touch", clientX: x, clientY: 100,
        screenX: x, screenY: 100,
      }));
    }
  }
  tap(100);
  assert.deepEqual(events, [1]);
  tap(100);
  assert.deepEqual(events, [1, 2]);
  tap(300);
  assert.deepEqual(events, [1, 2]);
  tap(300);
  assert.deepEqual(events, [1, 2, "reset"]);
});

test("iOS cannot focus the canvas with a follow-up click after opening the keyboard", (t) => {
  const canvas = new EventTarget();
  const input = {};
  globalThis.document = { activeElement: canvas };
  t.after(() => delete globalThis.document);
  preserveKeyboardFocus(canvas, input);
  function endTouch() {
    const event = new Event("touchend", { cancelable: true });
    if (canvas.dispatchEvent(event)) document.activeElement = canvas;
    return event.defaultPrevented;
  }
  assert.equal(endTouch(), false);
  document.activeElement = input;
  assert.equal(endTouch(), true);
  assert.equal(document.activeElement, input);
});
