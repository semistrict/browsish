// Where a toolbar button's bubble goes: extension popups (surfaces.ts) and the built-in Loopin's
// panel (loopin_panel.ts) hang from their buttons the same way.

/** Space kept between a bubble and the window edges. */
const BUBBLE_MARGIN = 8;
/** Gap between a bubble and the bottom of its toolbar button. */
const BUBBLE_ANCHOR_GAP = 4;

export interface BubblePlace {
  top: number;
  /** The room there is for the bubble at `top`. */
  maxWidth: number;
  maxHeight: number;
  /** The left edge of a bubble `width` wide. */
  leftFor(width: number): number;
}

/**
 * Just below `anchor`, right-aligned with it, else (when it is not on screen) in the top right
 * corner of `content`; always within the window.
 */
export function bubblePlace(anchor: HTMLElement | null, content: DOMRect): BubblePlace {
  const viewW = document.documentElement.clientWidth;
  const anchorRect = anchor?.getBoundingClientRect();
  const shown = anchorRect && anchorRect.width > 0 ? anchorRect : null;
  const top = Math.round(shown ? shown.bottom + BUBBLE_ANCHOR_GAP : content.top + BUBBLE_MARGIN);
  const right = shown ? shown.right : content.right - BUBBLE_MARGIN;
  return {
    top,
    maxWidth: viewW - 2 * BUBBLE_MARGIN,
    maxHeight: window.innerHeight - top - BUBBLE_MARGIN,
    leftFor: (width) => Math.max(BUBBLE_MARGIN, Math.min(Math.round(right - width), viewW - BUBBLE_MARGIN - width)),
  };
}
