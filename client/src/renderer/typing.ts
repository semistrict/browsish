// Typing ahead: draws the letters the viewer types before the page does, which on a slow network
// takes a round trip to show them. docs/PROTOCOL.md, "Typing ahead", has the whole of it.
//
// The page's field stays the page's. The server says where its caret is and which key presses it
// has handled, never what is in the field, and how the printable characters look there. What to
// draw over the page is what the key presses it has not handled yet will do to it. Whenever the
// page does something else, the page is right.

import type { AlphabetGlyph, TextCaret } from "../bvs/types";

const MODIFIER_SHIFT = 1;
/** Keys that change no text and move no caret. */
const IDLE_KEYS = /^(Shift|Control|Alt|Meta|OS|CapsLock|NumLock|ScrollLock|Fn)/;
/** After a wrong guess in a field, this many right ones are needed for guesses to show again. */
const RIGHT_GUESSES_TO_TRUST = 3;
/** More presses than this are not waited for one by one. */
const MAX_PRESSES = 64;
/** How far the text may end from where the letters' widths put that: widths get rounded... */
const END_TOLERANCE_PX = 1;
/** ...and pairs of letters may be closer together, by up to this part of the font size. */
const KERNING_TOLERANCE_EM = 0.15;
/** Closer to the end of its box than this, the caret is where the field starts to scroll. */
const EDGE_PX = 2;

export interface Alphabet {
  fontId: bigint;
  size: number;
  glyphs: AlphabetGlyph[];
}

interface Letter {
  glyph: number;
  advance: number;
}

/**
 * A key press or click: it types a character, deletes the last one, or there is no telling. Or a
 * paste, which has the number of the press after it: scenes do not say whether they show it.
 */
interface Press {
  seq: bigint;
  does: { types: string } | "deletes" | "unknown" | "pastes";
}

/** The end of the text in a field. */
interface TextEnd {
  x: number;
  length: number;
  /** The letters before the caret that are known, which the viewer typed. */
  letters: readonly Letter[];
}

/** What a scene shows of the field that has the focus. */
interface Field {
  caret: TextCaret;
  end: TextEnd;
  /** Fields of the same run have the text before their known letters in common. */
  run: number;
}

/** Glyphs of a line, and the x of each. */
export interface Glyphs {
  ids: Uint16Array;
  xs: Float32Array;
}

/** What to draw over the page, in CSS px of the viewport. */
export interface TypingOverlay {
  /** Letters the page still shows and will not: `[from, to]` across, empty when there are none. */
  erase: [number, number];
  fontId: bigint;
  size: number;
  /** The last letter that stays, if the viewer typed it: the page's caret is partly over it. */
  kept: Glyphs;
  /** The letters to come. */
  added: Glyphs;
  /** Where the text then ends, and the caret goes. */
  endX: number;
  /** The page's own caret, with the line and the box its text is in. */
  line: TextCaret;
}

export interface TypingCounts {
  /** Key presses drawn before the page showed them. */
  shown: number;
  /** Key presses that did what was guessed, shown or not, and those that did not. */
  right: number;
  wrong: number;
  /** Presses the page has not handled yet, as far as is known. */
  waiting: number;
}

export class TypingAhead {
  private readonly alphabets = new Map<bigint, Map<string, AlphabetGlyph>>();
  private readonly fonts = new Map<bigint, { fontId: bigint; size: number }>();
  /** The field in the latest scene. */
  private field: Field | null = null;
  /** The field on screen: that of the latest scene that has been drawn. */
  private drawn: Field | null = null;
  private runs = 0;
  /** What the page has not handled yet, as far as is known. */
  private presses: Press[] = [];
  /** The last press the page is known to have handled. */
  private handled = 0n;
  /** Right guesses since the last wrong one, in fields where one was wrong. */
  private readonly distrusted = new Map<number, number>();
  private shown = 0;
  private right = 0;
  private wrong = 0;

  get counts(): TypingCounts {
    const { shown, right, wrong } = this;
    return { shown, right, wrong, waiting: this.presses.length };
  }

  defineAlphabet(alphabetId: bigint, { fontId, size, glyphs }: Alphabet): void {
    this.fonts.set(alphabetId, { fontId, size });
    this.alphabets.set(
      alphabetId,
      new Map(glyphs.map((g) => [String.fromCharCode(g.character), g])),
    );
  }

  /** The viewer pressed a key. Returns whether that shows. */
  key(seq: bigint, modifiers: number, key: string, text: string): boolean {
    if (IDLE_KEYS.test(key)) return false;
    const plain = (modifiers & ~MODIFIER_SHIFT) === 0;
    if (plain && key === "Backspace") return this.press({ seq, does: "deletes" });
    if (plain && text.length === 1 && text >= " ") return this.press({ seq, does: { types: text } });
    return this.press({ seq, does: "unknown" });
  }

  /** The viewer clicked, which may move the caret. */
  click(seq: bigint): void {
    this.press({ seq, does: "unknown" });
  }

  /** The viewer pasted something, after which its next press will be `nextSeq`. */
  paste(nextSeq: bigint): void {
    this.press({ seq: nextSeq, does: "pastes" });
  }

  /** The page of another tab, or of a new connection, is shown. */
  reset(): void {
    this.field = null;
    this.drawn = null;
    this.presses = [];
    this.distrusted.clear();
  }

  /** A scene came, with its caret. */
  scene(caret: TextCaret | null): void {
    this.advance(caret, caret?.lastPress ?? 0n);
  }

  /**
   * The page has handled every press up to `seq`, and what they did has been sent. Returns
   * whether what is to be drawn may have changed.
   */
  acknowledge(seq: bigint): boolean {
    if (this.presses.length === 0 || this.presses[0].seq > seq) return false;
    this.advance(this.field?.caret ?? null, seq);
    return true;
  }

  /** The latest scene is being drawn, with everything that came with it. */
  settle(): void {
    this.drawn = this.field;
  }

  /** What to draw over the page, if it does not show yet what was typed. */
  overlay(): TypingOverlay | null {
    const { drawn, field } = this;
    if (!drawn || !field || drawn.run !== field.run || this.presses.length === 0) return null;
    if (this.distrusted.has(field.caret.fieldId)) return null;
    const font = this.fonts.get(field.caret.alphabetId);
    if (!font) return null;

    const from = drawn.end.letters;
    const to = this.foresee(field, this.presses).end.letters;
    let same = 0;
    while (same < from.length && same < to.length && from[same].glyph === to[same].glyph) same += 1;
    if (same === from.length && same === to.length) return null;
    // From where the page's text ends, which is nearer the truth than adding up widths.
    const end = drawn.end.x;
    const start = end - widthOf(from.slice(same));
    const kept = to.slice(0, same).slice(-1);
    const added = to.slice(same);
    return {
      erase: [start, end],
      ...font,
      kept: glyphsFrom(start - widthOf(kept), kept),
      added: glyphsFrom(start, added),
      endX: start + widthOf(added),
      line: drawn.caret,
    };
  }

  private press(press: Press): boolean {
    this.presses.push(press);
    if (this.presses.length > MAX_PRESSES) this.presses = [{ seq: press.seq, does: "unknown" }];
    if (!this.field) return false;
    if (this.distrusted.has(this.field.caret.fieldId)) return false;
    const shows = this.foresee(this.field, this.presses).all;
    if (shows) this.shown += 1;
    return shows;
  }

  /** The page has handled every press up to `seq`, and now shows `caret`. */
  private advance(caret: TextCaret | null, seq: bigint): void {
    if (seq > this.handled) this.handled = seq;
    const pending = this.presses.findIndex((p) => p.seq > this.handled);
    const done = this.presses.splice(0, pending < 0 ? this.presses.length : pending);
    const before = this.field;
    // At the end of its box the field scrolls instead of moving the end of the text.
    if (!caret || caret.x >= caret.clip[2] - EDGE_PX) {
      this.field = null;
      return;
    }
    if (before && isSameLine(before.caret, caret)) {
      const { end, all } = this.foresee(before, done);
      if (all && this.isAt(end, caret, done.length)) {
        if (done.length > 0) this.wasRight(caret.fieldId, done.length);
        this.field = { caret, run: before.run, end: { ...end, x: caret.x } };
        return;
      }
      const mayShowPaste = this.presses[0]?.does === "pastes";
      if (all && done.length > 0 && !mayShowPaste) this.wasWrong(caret.fieldId, done.length);
    }
    this.runs += 1;
    this.field = { caret, run: this.runs, end: { x: caret.x, length: caret.length, letters: [] } };
  }

  /** What `presses` do to `field`, up to the first of which there is no telling (`all` if none). */
  private foresee({ caret, end }: Field, presses: readonly Press[]): { end: TextEnd; all: boolean } {
    const letters = [...end.letters];
    let { x, length } = end;
    const upTo = (all: boolean) => ({ end: { x, length, letters }, all });
    for (const { does } of presses) {
      if (does === "unknown" || does === "pastes") return upTo(false);
      if (does === "deletes") {
        const deleted = letters.pop();
        if (!deleted) return upTo(false);
        x -= deleted.advance;
        length -= 1;
        continue;
      }
      const glyph = this.alphabets.get(caret.alphabetId)?.get(does.types);
      if (!glyph) return upTo(false);
      const advance = glyph.advance + caret.letterSpacing;
      const isFull = length >= caret.length + caret.room;
      if (isFull || x + advance >= caret.clip[2] - EDGE_PX) return upTo(false);
      letters.push({ glyph: glyph.glyph, advance });
      x += advance;
      length += 1;
    }
    return upTo(true);
  }

  private isAt(end: TextEnd, caret: TextCaret, guesses: number): boolean {
    const size = this.fonts.get(caret.alphabetId)?.size ?? 0;
    const tolerance = END_TOLERANCE_PX + guesses * KERNING_TOLERANCE_EM * size;
    return end.length === caret.length && Math.abs(end.x - caret.x) <= tolerance;
  }

  private wasRight(fieldId: number, guesses: number): void {
    this.right += guesses;
    const right = this.distrusted.get(fieldId);
    if (right === undefined) return;
    if (right + guesses >= RIGHT_GUESSES_TO_TRUST) this.distrusted.delete(fieldId);
    else this.distrusted.set(fieldId, right + guesses);
  }

  private wasWrong(fieldId: number, guesses: number): void {
    this.wrong += guesses;
    this.distrusted.set(fieldId, 0);
  }
}

function widthOf(letters: readonly Letter[]): number {
  return letters.reduce((width, letter) => width + letter.advance, 0);
}

function glyphsFrom(x: number, letters: readonly Letter[]): Glyphs {
  return {
    ids: Uint16Array.from(letters, (letter) => letter.glyph),
    xs: Float32Array.from(letters, (_, i) => x + widthOf(letters.slice(0, i))),
  };
}

function isSameLine(a: TextCaret, b: TextCaret): boolean {
  return a.fieldId === b.fieldId && a.alphabetId === b.alphabetId && Math.abs(a.top - b.top) < 0.5;
}
