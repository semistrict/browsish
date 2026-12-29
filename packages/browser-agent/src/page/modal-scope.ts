/**
 * Detects the topmost visually visible modal dialog (`aria-modal="true"` or native `dialog:modal`)
 * in a document, so snapshots can scope to the active modal instead of dumping the inert background
 * page behind it.
 */

export interface VisibleModal {
  element: Element;
  label?: string;
}

const MODAL_SELECTOR = '[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"], dialog:modal';
const MAX_SHADOW_DEPTH = 4;

function isLoopinOverlay(el: Element): boolean {
  return el.hasAttribute("data-loopin-overlay") || Boolean(el.closest("[data-loopin-overlay]"));
}

function collectModalCandidates(root: Document | ShadowRoot, depth = 0, out: Element[] = []): Element[] {
  for (const el of root.querySelectorAll(MODAL_SELECTOR)) {
    if (!isLoopinOverlay(el)) out.push(el);
  }
  if (depth >= MAX_SHADOW_DEPTH) return out;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node as Element;
    if (el.shadowRoot && !isLoopinOverlay(el)) {
      collectModalCandidates(el.shadowRoot, depth + 1, out);
    }
  }
  return out;
}

function flatParent(el: Element): Element | null {
  if (el.assignedSlot) return el.assignedSlot;
  if (el.parentElement) return el.parentElement;
  const root = el.getRootNode();
  return root instanceof ShadowRoot ? root.host : null;
}

function isAriaHidden(el: Element): boolean {
  for (let cur: Element | null = el; cur; cur = flatParent(cur)) {
    if (cur.getAttribute("aria-hidden")?.toLowerCase() === "true") return true;
  }
  return false;
}

function isVisuallyVisible(el: Element): boolean {
  if (el instanceof HTMLDialogElement && !el.open) return false;
  if (isAriaHidden(el)) return false;

  const checkVis = (el as Element & { checkVisibility?: (opts?: Record<string, boolean>) => boolean }).checkVisibility;
  if (typeof checkVis === "function") {
    try {
      if (!checkVis.call(el, { checkOpacity: true, checkVisibilityCSS: true })) return false;
    } catch {
      // Fall back to computed style checks below.
    }
  }

  const style = getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") {
    return false;
  }
  if (parseFloat(style.opacity) <= 0) return false;

  const rect = el.getBoundingClientRect();
  if (rect.width < 1 || rect.height < 1) return false;

  const vw = window.innerWidth || document.documentElement.clientWidth;
  const vh = window.innerHeight || document.documentElement.clientHeight;
  let left = Math.max(0, rect.left);
  let top = Math.max(0, rect.top);
  let right = Math.min(vw, rect.right);
  let bottom = Math.min(vh, rect.bottom);
  if (right - left < 1 || bottom - top < 1) return false;

  // Check clipping ancestors so off-canvas/clipped modals never hide the page.
  let position = style.position;
  for (let cur = flatParent(el); cur; cur = flatParent(cur)) {
    if (position === "fixed" || cur === document.documentElement || cur === document.body) break;
    const curStyle = getComputedStyle(cur);
    if (position === "absolute" && curStyle.position === "static") continue;
    position = curStyle.position;
    if (curStyle.overflowX === "visible" && curStyle.overflowY === "visible") continue;
    const cr = cur.getBoundingClientRect();
    left = Math.max(left, cr.left);
    top = Math.max(top, cr.top);
    right = Math.min(right, cr.right);
    bottom = Math.min(bottom, cr.bottom);
    if (right - left < 1 || bottom - top < 1) return false;
  }

  return true;
}

function containsFlat(ancestor: Element, target: Element): boolean {
  for (let cur: Element | null = target; cur; cur = flatParent(cur)) {
    if (cur === ancestor) return true;
  }
  return false;
}

function hitRankInStack(el: Element): number | null {
  const rect = el.getBoundingClientRect();
  const vw = window.innerWidth || document.documentElement.clientWidth;
  const vh = window.innerHeight || document.documentElement.clientHeight;
  const x = Math.max(0, Math.min(vw - 1, (Math.max(0, rect.left) + Math.min(vw, rect.right)) / 2));
  const y = Math.max(0, Math.min(vh - 1, (Math.max(0, rect.top) + Math.min(vh, rect.bottom)) / 2));

  const root = el.getRootNode();
  const hits =
    root instanceof ShadowRoot && typeof root.elementsFromPoint === "function"
      ? root.elementsFromPoint(x, y)
      : document.elementsFromPoint(x, y);

  let rank = 0;
  for (const hit of hits) {
    if (isLoopinOverlay(hit)) continue;
    if (containsFlat(el, hit)) return rank;
    rank += 1;
  }
  return null;
}

function modalLabel(el: Element): string | undefined {
  const ariaLabel = el.getAttribute("aria-label")?.trim();
  if (ariaLabel) return ariaLabel.slice(0, 80);

  const labelledBy = el.getAttribute("aria-labelledby")?.trim();
  if (labelledBy) {
    const root = el.getRootNode();
    const doc = root instanceof ShadowRoot ? root : document;
    const parts = labelledBy
      .split(/\s+/)
      .map((id) => doc.getElementById(id)?.textContent?.trim())
      .filter((t): t is string => Boolean(t));
    if (parts.length > 0) return parts.join(" ").replace(/\s+/g, " ").slice(0, 80);
  }

  const heading = el.querySelector("h1, h2, h3, [role='heading']");
  const headingText = heading?.textContent?.replace(/\s+/g, " ").trim();
  if (headingText) return headingText.slice(0, 80);

  return undefined;
}

/**
 * Returns the topmost visible modal dialog in `doc`, or `null` when no visible modal is open.
 */
export function findTopmostVisibleModal(doc: Document): VisibleModal | null {
  const candidates = collectModalCandidates(doc).filter(isVisuallyVisible);
  if (candidates.length === 0) return null;

  // Verify at least one candidate is actually hit-testable (not covered/transparently hidden).
  const scored = candidates
    .map((el, docIndex) => {
      const rank = hitRankInStack(el);
      const z = Number.parseInt(getComputedStyle(el).zIndex, 10);
      return { el, docIndex, rank, zIndex: Number.isFinite(z) ? z : 0 };
    })
    .filter((entry) => entry.rank !== null);

  if (scored.length === 0) return null;
  if (scored.length === 1) {
    const chosen = scored[0]!.el;
    return { element: chosen, label: modalLabel(chosen) };
  }

  // Prefer the modal closest to the top of the hit-test stack (lowest rank), then highest z-index,
  // then last in document order (matching CSS stacking tie-breaks).
  scored.sort((a, b) => {
    if (a.rank! !== b.rank!) return a.rank! - b.rank!;
    if (a.zIndex !== b.zIndex) return b.zIndex - a.zIndex;
    return b.docIndex - a.docIndex;
  });

  const chosen = scored[0]!.el;
  return { element: chosen, label: modalLabel(chosen) };
}
