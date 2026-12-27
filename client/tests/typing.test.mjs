import assert from "node:assert/strict";
import test from "node:test";
import { TypingAhead } from "../src/renderer/typing.ts";

const ALPHABET = 5n;
const WIDTHS = { a: 8, b: 9, i: 4, " ": 4, A: 10 };
const SHIFT = 1;
const CTRL = 2;

/**
 * A page with a text field and a viewer of it, with the network in between: what the viewer types
 * reaches the page when `handle` is called, and what the page draws reaches the viewer at once.
 */
class Rig {
  typing = new TypingAhead();
  seq = 0n;
  /** Keys on their way to the page. */
  sent = [];
  /** What the page does with a key; by default it types it. */
  onKey = (text, key) => (key === "Backspace" ? text.slice(0, -1) : text + key);
  text = "";
  fieldId = 1;
  left = 10;
  top = 20;
  right = 200;
  maxLength = 1000;
  lastPress = 0n;
  /** What the page has had in the field since the scene the viewer has drawn, that one first. */
  sinceDrawn = [];

  constructor() {
    const glyphs = Object.entries(WIDTHS).map(([c, advance]) => ({
      character: c.charCodeAt(0),
      glyph: c.charCodeAt(0),
      advance,
    }));
    this.typing.defineAlphabet(ALPHABET, { fontId: 9n, size: 16, glyphs });
  }

  caret() {
    const width = [...this.text].reduce((sum, c) => sum + (WIDTHS[c] ?? 12), 0);
    return {
      fieldId: this.fieldId,
      length: this.text.length,
      room: this.maxLength - this.text.length,
      left: this.left,
      x: Math.round(this.left + width),
      baseline: this.top + 14,
      top: this.top,
      bottom: this.top + 18,
      clip: [this.left, this.top, this.right, this.top + 18],
      color: 0xff000000,
      caretColor: 0xff000000,
      letterSpacing: 0,
      alphabetId: ALPHABET,
      lastPress: this.lastPress,
    };
  }

  /** The page draws, and the viewer draws that. */
  draw(caret = this.caret()) {
    this.typing.scene(caret);
    this.typing.settle();
  }

  type(...keys) {
    for (const key of keys) {
      this.seq += 1n;
      this.sent.push({ seq: this.seq, key });
      this.typing.key(this.seq, 0, key, key.length === 1 ? key : "");
    }
  }

  click(field) {
    this.seq += 1n;
    this.sent.push({ seq: this.seq, field });
    this.typing.click(this.seq);
  }

  /** The next `count` presses reach the page. */
  handle(count = this.sent.length) {
    for (const { seq, key, field } of this.sent.splice(0, count)) {
      this.lastPress = seq;
      if (field) Object.assign(this, field);
      else this.text = this.onKey(this.text, key);
      this.sinceDrawn.push(this.text);
    }
  }

  /** The text on the viewer's screen, from the page's and what is drawn over it. */
  shown() {
    const overlay = this.typing.overlay();
    if (!overlay) return this.pageText;
    let kept = this.pageText;
    let x = overlay.erase[1];
    while (x > overlay.erase[0] + 0.5) {
      x -= WIDTHS[kept.at(-1)];
      kept = kept.slice(0, -1);
    }
    return kept + String.fromCharCode(...overlay.added.ids);
  }

  /** The text in the scene the viewer has drawn. */
  get pageText() {
    return this.drawnText ?? this.text;
  }
}

/** A rig whose viewer has drawn an empty field with the focus. */
function focused(text = "") {
  const rig = new Rig();
  rig.text = text;
  show(rig);
  return rig;
}

function show(rig) {
  rig.draw();
  rig.drawnText = rig.text;
  rig.sinceDrawn = [rig.text];
}

test("letters show when typed, and stay as the page catches up with them", () => {
  const rig = focused();
  rig.type("a", "b");
  assert.equal(rig.shown(), "ab");
  const overlay = rig.typing.overlay();
  assert.deepEqual([...overlay.added.xs], [10, 18]);
  assert.equal(overlay.endX, 27);

  rig.handle(1);
  show(rig);
  assert.equal(rig.shown(), "ab");
  assert.equal(String.fromCharCode(...rig.typing.overlay().added.ids), "b", "the page shows the a");
  assert.deepEqual(rig.typing.overlay().kept, { ids: Uint16Array.of("a".charCodeAt(0)), xs: Float32Array.of(10) });
  rig.type("i");
  assert.equal(rig.shown(), "abi");
  rig.handle();
  show(rig);
  assert.equal(rig.typing.overlay(), null);
  assert.deepEqual(rig.typing.counts, { shown: 3, right: 3, wrong: 0, waiting: 0 });
});

test("until a scene is drawn, what is drawn goes over the one before", () => {
  const rig = focused();
  rig.type("a", "b");
  rig.handle(1);
  rig.typing.scene(rig.caret());
  assert.equal(String.fromCharCode(...rig.typing.overlay().added.ids), "ab");
  rig.typing.settle();
  assert.equal(String.fromCharCode(...rig.typing.overlay().added.ids), "b");
});

test("Backspace takes away a letter, whether the page shows it or not", () => {
  const rig = focused("xx");
  rig.type("a", "b", "Backspace");
  assert.equal(rig.shown(), "xxa");
  rig.handle(2);
  show(rig);
  assert.equal(rig.text, "xxab");
  assert.equal(rig.shown(), "xxa");
  assert.equal(rig.typing.overlay().added.ids.length, 0);
  rig.type("i");
  assert.equal(rig.shown(), "xxai");
  rig.handle();
  show(rig);
  assert.equal(rig.typing.overlay(), null);
  assert.equal(rig.typing.counts.wrong, 0);
});

test("a letter that is not known cannot be taken away, nor what follows guessed", () => {
  const rig = focused("xx");
  rig.type("Backspace", "a");
  assert.equal(rig.typing.overlay(), null);
  rig.handle();
  show(rig);
  rig.type("b");
  assert.equal(rig.shown(), "xab");
  assert.equal(rig.typing.counts.wrong, 0);
});

test("a letter typed and taken away again leaves nothing to draw", () => {
  const rig = focused();
  rig.type("a", "Backspace");
  assert.equal(rig.typing.overlay(), null);
});

test("what is typed after a click shows once the page has the field, and none of it twice", () => {
  for (const handledWithTheClick of [0, 1, 2]) {
    const rig = new Rig();
    rig.typing.scene(null);
    rig.click({ fieldId: 2, text: "" });
    rig.type("a", "b", "i");
    assert.equal(rig.typing.overlay(), null);
    rig.handle(1 + handledWithTheClick);
    show(rig);
    assert.equal(rig.shown(), "abi", `${handledWithTheClick} letters came with the click`);
  }
});

test("letters typed before a click elsewhere still show, those after it do not", () => {
  const rig = focused();
  rig.type("a");
  rig.click({ fieldId: 2, text: "", top: 80 });
  rig.type("b");
  assert.equal(rig.shown(), "a");
  rig.handle(1);
  show(rig);
  assert.equal(rig.typing.overlay(), null);
  rig.handle(1);
  show(rig);
  assert.equal(rig.shown(), "b");
  assert.equal(rig.typing.overlay().line.top, 80);
});

test("keys that do who knows what stop the guessing until the page has handled them", () => {
  for (const [key, modifiers, text] of [
    ["Enter", 0, "\r"],
    ["ArrowLeft", 0, ""],
    ["Tab", 0, ""],
    ["Delete", 0, ""],
    ["a", CTRL, "a"],
    ["Backspace", CTRL, ""],
    ["Dead", 0, ""],
    ["é", 0, "é"],
    ["Unidentified", 0, "ab"],
  ]) {
    const rig = focused();
    rig.seq += 1n;
    rig.typing.key(rig.seq, modifiers, key, text);
    rig.type("a");
    assert.equal(rig.typing.overlay(), null, key);
    rig.lastPress = rig.seq;
    rig.sent = [];
    show(rig);
    rig.type("b");
    assert.equal(rig.shown(), "b", key);
    assert.equal(rig.typing.counts.wrong, 0, key);
  }
});

test("a scene may show a paste, which nothing numbers, before it is known to be handled", () => {
  const rig = focused();
  rig.type("a", "b");
  rig.typing.paste(rig.seq + 1n);
  rig.type("m");
  assert.equal(rig.shown(), "ab", "nobody knows where the paste ends");
  rig.handle(2);
  rig.text += "xx";
  show(rig);
  assert.equal(rig.shown(), "abxx");
  rig.handle();
  show(rig);
  assert.equal(rig.shown(), "abxxm");
  assert.equal(rig.typing.counts.wrong, 0);
  rig.type("i");
  assert.equal(rig.shown(), "abxxmi", "the field is still trusted");
});

test("modifier keys on their own do nothing", () => {
  const rig = focused();
  rig.seq += 1n;
  assert.equal(rig.typing.key(rig.seq, SHIFT, "Shift", ""), false);
  rig.seq += 1n;
  assert.equal(rig.typing.key(rig.seq, SHIFT, "A", "A"), true);
  assert.equal(rig.shown(), "A");
});

test("letters the page refuses go with the scene after them, and none show until it takes some", () => {
  const rig = focused();
  rig.onKey = (text) => text;
  rig.type("a");
  assert.equal(rig.shown(), "a");
  show(rig);
  assert.equal(rig.shown(), "a", "a scene from before the press says nothing of it");
  rig.handle();
  show(rig);
  assert.equal(rig.typing.overlay(), null);
  assert.equal(rig.typing.counts.wrong, 1);

  rig.onKey = (text, key) => text + key;
  for (const key of ["a", "b", "a"]) {
    rig.type(key);
    assert.equal(rig.typing.overlay(), null, "not trusted yet");
    rig.handle();
    show(rig);
  }
  rig.type("i");
  assert.equal(rig.shown(), "abai");
});

test("a page that changes what was typed is right at once", () => {
  const rig = focused();
  rig.onKey = (text, key) => `${text}${key} `;
  rig.type("a", "b");
  rig.handle(1);
  show(rig);
  assert.equal(rig.typing.overlay(), null);
  assert.equal(rig.typing.counts.wrong, 1);
});

test("a distrusted field does not make another one distrusted", () => {
  const rig = focused();
  rig.onKey = (text) => text;
  rig.type("a");
  rig.handle();
  show(rig);
  rig.onKey = (text, key) => text + key;
  rig.click({ fieldId: 2 });
  rig.handle();
  show(rig);
  rig.type("a");
  assert.equal(rig.shown(), "a");
});

test("a page that changes the text by itself does not count as a wrong guess", () => {
  const rig = focused("ab");
  rig.type("i");
  rig.text = "";
  show(rig);
  assert.equal(rig.shown(), "i", "it is typed after what the page has now");
  assert.equal(rig.typing.counts.wrong, 0);
});

test("a page that moves takes what was typed along", () => {
  const rig = focused();
  rig.type("a");
  rig.top = 60;
  show(rig);
  assert.equal(rig.shown(), "a");
  assert.equal(rig.typing.overlay().line.top, 60);
});

test("nothing is drawn where the field would scroll, and it starts again when it need not", () => {
  const rig = focused();
  rig.right = 40;
  show(rig);
  rig.type("a", "a", "a", "a", "a");
  assert.equal(rig.shown(), "aaa", "the fourth would end at the edge");
  rig.handle();
  show(rig);
  assert.equal(rig.typing.overlay(), null);
  assert.equal(rig.typing.counts.wrong, 0);
  rig.text = "";
  show(rig);
  rig.type("b");
  assert.equal(rig.shown(), "b");
});

test("no more letters are drawn than the field takes", () => {
  const rig = focused("x");
  rig.maxLength = 3;
  rig.onKey = (text, key) => (key === "Backspace" ? text.slice(0, -1) : (text + key).slice(0, 3));
  show(rig);
  rig.type("a", "b", "i");
  assert.equal(rig.shown(), "xab");
  rig.handle();
  show(rig);
  assert.equal(rig.typing.overlay(), null);
  rig.type("Backspace", "a");
  assert.equal(rig.shown(), "xab", "with a letter lost, those before the caret are not known");
  assert.equal(rig.typing.counts.wrong, 0);
});

test("letters closer together than their widths are not a wrong guess", () => {
  const rig = focused();
  rig.type("a", "b");
  rig.handle();
  rig.draw({ ...rig.caret(), x: rig.caret().x - 2 });
  assert.equal(rig.typing.counts.wrong, 0);
  rig.type("i");
  assert.equal(rig.typing.overlay().added.xs[0], rig.caret().x - 2, "where the page has the caret");
});

test("letter spacing moves every letter", () => {
  const rig = focused();
  rig.draw({ ...rig.caret(), letterSpacing: 3 });
  rig.type("a", "b");
  assert.deepEqual([...rig.typing.overlay().added.xs], [10, 21]);
  assert.equal(rig.typing.overlay().endX, 33);
});

test("no field, no letters: a password field has no caret", () => {
  const rig = focused();
  rig.draw(null);
  rig.type("a");
  assert.equal(rig.typing.overlay(), null);
  rig.handle();
  rig.draw(null);
  assert.equal(rig.typing.counts.wrong, 0);
  assert.equal(rig.typing.counts.waiting, 0, "nothing there is waited for");

  rig.text = "";
  rig.fieldId = 2;
  show(rig);
  rig.type("b");
  assert.equal(rig.shown(), "b", "in the next field, what was typed before is over");
});

test("another tab starts afresh", () => {
  const rig = focused();
  rig.type("a");
  rig.typing.reset();
  assert.equal(rig.typing.overlay(), null);
  show(rig);
  assert.equal(rig.typing.overlay(), null);
  rig.type("b");
  assert.equal(String.fromCharCode(...rig.typing.overlay().added.ids), "b");
});

test("a page that handles nothing for long is waited for as a whole", () => {
  const rig = focused();
  rig.right = 10_000;
  show(rig);
  rig.type(...Array(70).fill("a"));
  rig.handle();
  show(rig);
  assert.equal(rig.typing.overlay(), null);
  rig.type("b");
  assert.equal(String.fromCharCode(...rig.typing.overlay().added.ids), "b");
});

test("any order of typing, handling and drawing ends with what the page shows", () => {
  let state = 12345;
  const random = (n) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return (state >>> 16) % n;
  };
  let guessed = 0;
  for (let round = 0; round < 300; round++) {
    const rig = focused();
    rig.right = 120;
    show(rig);
    const refuses = random(4) === 0;
    if (refuses) rig.onKey = (text, key) => (key === "b" ? text : key === "Backspace" ? text.slice(0, -1) : text + key);
    for (let step = 0; step < 40; step++) {
      const what = random(8);
      if (what < 4) rig.type(["a", "b", "i", "Backspace"][random(4)]);
      else if (what === 4) rig.click({ fieldId: 1 + random(3), text: "" });
      else if (what < 7) rig.handle(1 + random(3));
      else show(rig);
      // It may lag behind, where it stops guessing, but never shows what will not come to be.
      if (refuses || rig.sent.some((press) => press.field)) continue;
      const toCome = [...rig.sinceDrawn];
      for (const { key } of rig.sent) toCome.push(rig.onKey(toCome.at(-1), key));
      assert.ok(toCome.includes(rig.shown()), `round ${round}: ${rig.shown()} is none of ${toCome}`);
      guessed += rig.shown() === toCome.at(-1) && rig.sent.length > 0;
    }
    rig.handle();
    show(rig);
    assert.equal(rig.typing.overlay(), null);
    if (!refuses) assert.equal(rig.typing.counts.wrong, 0, `round ${round}`);
  }
  assert.ok(guessed > 500, `it guessed all of what was typed only ${guessed} times`);
});
