/** No live objects are serialized. Element numbers are local to this document. */
export interface EvaluationSnapshot {
  html: string;
  url: string;
  target: number | null;
}

export interface EvaluationOutput {
  valueJson: string;
  highlights: { id: number; color: string }[];
}

export type ElementAction =
  | { type: "textContent" | "value" | "scrollIntoView" | "focus" | "click" }
  | { type: "highlight"; color: string }
  | { type: "getAttribute"; name: string }
  | { type: "fill"; value: string };

export interface EvaluationBridge {
  query(selector: string, all: boolean): Promise<number[]>;
  act(id: number, action: ElementAction): Promise<string | null>;
}

const skip = "script, style, noscript, template, object, embed, meta, link, [data-loopin-overlay]";
const maxLength = 4 * 1024 * 1024;

export function createSnapshotCapture() {
  const documentId = crypto.getRandomValues(new Uint32Array(4)).join("-");
  const ids = new WeakMap<Element, number>();
  // Keep queried handles cheap to revisit without keeping removed nodes alive.
  const handles = new Map<number, WeakRef<Element>>();
  const collected = new FinalizationRegistry<number>((id) => handles.delete(id));
  let next = 1;

  function identify(node: Element) {
    let id = ids.get(node);
    if (!id) {
      id = next++;
      ids.set(node, id);
    }
    return id;
  }

  function checkDocument(expected: string) {
    if (expected !== documentId) throw new Error("The page changed during evaluation.");
  }

  function query(expected: string, selector: string, all: boolean) {
    checkDocument(expected);
    const results: number[] = [];
    for (const node of document.querySelectorAll(selector)) {
      if (node.closest(skip)) continue;
      if (results.length === 500) throw new Error("More than 500 matches. Narrow the selector.");
      const id = identify(node);
      if (!handles.has(id)) {
        handles.set(id, new WeakRef(node));
        collected.register(node, id);
      }
      results.push(id);
      if (!all) break;
    }
    return results;
  }

  function act(expected: string, id: number, action: ElementAction): string | null {
    checkDocument(expected);
    const node = handles.get(id)?.deref();
    if (!node?.isConnected || node.ownerDocument !== document || node.closest(skip)) {
      throw new Error("Element is no longer available.");
    }
    const input = node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement;
    const sensitive = node instanceof HTMLInputElement && ["password", "hidden", "file"].includes(node.type);
    switch (action.type) {
      case "textContent": return node.textContent;
      case "getAttribute":
        if (/^(on|nonce$|srcdoc$|value$)/i.test(action.name)) throw new Error("Unsupported attribute.");
        return node.getAttribute(action.name);
      case "value":
        if (sensitive || !(input || node instanceof HTMLSelectElement)) throw new Error("Unsupported field.");
        return node.value;
      case "scrollIntoView": node.scrollIntoView({ block: "center" }); break;
      case "highlight": highlight(expected, [{ id, color: action.color }]); break;
      case "focus":
      case "click":
        if (!(node instanceof HTMLElement)) throw new Error("Expected an HTML element.");
        if (action.type === "click") node.click();
        else node.focus();
        break;
      case "fill":
        if (!input || sensitive || node.disabled || node.readOnly ||
            (node instanceof HTMLInputElement && !["text", "search", "tel", "url", "email", "number"].includes(node.type))) {
          throw new Error("Expected an editable text field.");
        }
        const prototype = node instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
        Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(node, action.value);
        node.dispatchEvent(new Event("input", { bubbles: true }));
        node.dispatchEvent(new Event("change", { bubbles: true }));
        break;
    }
    return null;
  }

  function capture(target: Element | null) {
    // Build in an inert document. Do not invoke page custom-element constructors,
    // change the live tree, or include subframe documents in this frame's copy.
    const inert = document.implementation.createHTMLDocument();
    const root = inert.importNode(document.documentElement, true);
    const originals = document.querySelectorAll("*");
    const copies = [root, ...root.querySelectorAll("*")];
    let targetId: number | null = null;
    for (let i = 0; i < copies.length; i++) {
      const node = originals[i]!;
      const copy = copies[i]!;
      if (copy.matches(skip)) {
        copy.remove();
        continue;
      }
      const id = identify(node);
      if (node === target) targetId = id;
      for (const name of copy.getAttributeNames()) {
        if (/^(on|nonce$|srcdoc$|integrity$|value$)/i.test(name)) copy.removeAttribute(name);
      }
      copy.setAttribute("data-loopin-node", String(id));
      if (node instanceof HTMLInputElement) {
        if (!["password", "hidden", "file"].includes(node.type)) copy.setAttribute("value", node.value);
        copy.toggleAttribute("checked", node.checked);
      } else if (node instanceof HTMLTextAreaElement) {
        copy.textContent = node.value;
      } else if (node instanceof HTMLOptionElement) {
        copy.toggleAttribute("selected", node.selected);
        copy.setAttribute("value", node.value);
      } else if (node instanceof HTMLAnchorElement && node.hasAttribute("href")) {
        copy.setAttribute("href", node.href);
      }
    }
    if (target && targetId === null) throw new Error("Target unavailable in this snapshot.");
    const html = root.outerHTML;
    if (new Blob([html]).size > maxLength) throw new Error("Page snapshot exceeds 4 MiB. Use browser_snapshot instead.");
    return { documentId, snapshot: { html, url: location.href, target: targetId } };
  }

  function highlight(expectedDocument: string, changes: EvaluationOutput["highlights"]) {
    checkDocument(expectedDocument);
    const colors = new Map(changes.map(({ id, color }) => [id, color]));
    for (const node of document.querySelectorAll("*")) {
      const id = ids.get(node);
      if (id === undefined || !colors.has(id) || !(node instanceof HTMLElement)) continue;
      const color = colors.get(id)!;
      if (color === "" || CSS.supports("color", color)) node.style.backgroundColor = color;
    }
  }

  return { capture, highlight, query, act };
}
