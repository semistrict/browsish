import type { CommandError } from "@loopin/protocol";
import { InjectedScript, type PlaywrightInjectedScriptInstance } from "virtual:playwright-injected-script";
import type { TabSharingModel } from "../platform";
import { isOnHosts } from "../site-access";
import { prefixYamlRefs } from "../tabs/frame-snapshot";
import { createSnapshotCapture } from "./evaluation-snapshot";
import { evaluateJsInJs } from "virtual:loopin-native-evaluator";
import { annotateSnapshotHints } from "./control-hints";
import { findTopmostVisibleModal } from "./modal-scope";
import { createPageIndicator, showFarewell } from "./page-indicator";
import {
  PAGE_RUNTIME_VERSION,
  type ChildIframeInfo,
  type LoopinPageRuntime,
  type PageSnapshotOptions,
} from "./runtime-api";
import { filterPlaywrightSnapshot, pruneSnapshotNoise } from "./snapshot-filter";

/**
 * The engine this runtime runs in, for the Playwright injected script's engine-specific
 * workarounds (e.g. WebKit list-box `<option>` visibility). Chromium is the only engine that
 * reports a `Chrome/` token alongside `AppleWebKit/`; Safari and WKWebView report neither
 * `Chrome/` nor `Firefox/`.
 */
/** The host's `BrowserPlatform.tabSharing`, fixed by the page-runtime build (`pageRuntimeViteConfig`). */
declare const __LOOPIN_TAB_SHARING__: TabSharingModel;

function detectEngine(): "chromium" | "webkit" | "firefox" {
  const ua = navigator.userAgent;
  if (ua.includes("Firefox/")) return "firefox";
  if (ua.includes("AppleWebKit/") && !/(Chrome|Chromium|CriOS|Edg)\//.test(ua)) return "webkit";
  return "chromium";
}

/** A rectangle in the layout viewport's coordinates (those of `getBoundingClientRect`), in CSS px. */
interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

const intersect = (a: Box, b: Box): Box => ({
  left: Math.max(a.left, b.left),
  top: Math.max(a.top, b.top),
  right: Math.min(a.right, b.right),
  bottom: Math.min(a.bottom, b.bottom),
});

/** The part of the page on screen: the visual viewport, which pinch zoom shrinks and pans. */
function visibleArea(): Box {
  const visual = window.visualViewport;
  if (!visual) return { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
  return {
    left: visual.offsetLeft,
    top: visual.offsetTop,
    right: visual.offsetLeft + visual.width,
    bottom: visual.offsetTop + visual.height,
  };
}

/** An element's parent in the flat tree: through slots and out of shadow roots. */
function flatTreeParent(element: Element): Element | null {
  if (element.assignedSlot) return element.assignedSlot;
  if (element.parentElement) return element.parentElement;
  const root = element.getRootNode();
  return root instanceof ShadowRoot ? root.host : null;
}

/**
 * The padding boxes of the ancestors whose overflow clips `element` (scroll panes, `overflow:
 * hidden` cards), innermost first. Ancestors an absolutely positioned element escapes (those
 * below its containing block) do not clip it, nor does any ancestor clip a fixed element. The
 * root and body are left to the viewport.
 */
function clippingBoxes(element: Element): Box[] {
  const boxes: Box[] = [];
  let position = getComputedStyle(element).position;
  for (let node = flatTreeParent(element); node; node = flatTreeParent(node)) {
    if (position === "fixed" || node === document.documentElement || node === document.body) break;
    const style = getComputedStyle(node);
    const containsPositioned = position !== "absolute" || style.position !== "static";
    if (!containsPositioned) continue;
    position = style.position;
    if (style.display === "inline" || (style.overflowX === "visible" && style.overflowY === "visible")) continue;
    // client* sizes ignore CSS transforms, while the bounding rect has them: scale the padding
    // box by how much the border box was scaled, so a `scale(0.5)` pane clips at its visible edge.
    const rect = node.getBoundingClientRect();
    const layoutWidth = node instanceof HTMLElement ? node.offsetWidth : rect.width;
    const layoutHeight = node instanceof HTMLElement ? node.offsetHeight : rect.height;
    const scaleX = layoutWidth > 0 ? rect.width / layoutWidth : 1;
    const scaleY = layoutHeight > 0 ? rect.height / layoutHeight : 1;
    const left = rect.left + node.clientLeft * scaleX;
    const top = rect.top + node.clientTop * scaleY;
    boxes.push({ left, top, right: left + node.clientWidth * scaleX, bottom: top + node.clientHeight * scaleY });
  }
  return boxes;
}

/** Resolves once `count` frames have rendered, or after a short while in pages that render none. */
function framesRendered(count: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 100);
    const next = (left: number) =>
      requestAnimationFrame(() => {
        if (left > 1) next(left - 1);
        else {
          clearTimeout(timer);
          resolve();
        }
      });
    next(count);
  });
}

/** Computes this frame's index path from `window.top` using cross-origin-safe `WindowProxy` indexing. */
function computeFramePath(): number[] {
  const path: number[] = [];
  let current: Window = window;
  for (let depth = 0; depth < 32; depth += 1) {
    let parent: Window;
    try {
      parent = current.parent;
    } catch {
      break;
    }
    if (!parent || parent === current) break;
    let index = -1;
    try {
      const len = parent.length;
      for (let i = 0; i < len; i += 1) {
        if (parent[i] === current) {
          index = i;
          break;
        }
      }
    } catch {
      // Cross-origin frame index lookup unexpectedly blocked
    }
    path.unshift(index);
    current = parent;
  }
  return path;
}

function parseHttpOrigin(rawUrl: string): string | undefined {
  if (!rawUrl) return undefined;
  try {
    const parsed = new URL(rawUrl, window.location.href);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.origin;
    }
  } catch {
    // Non-URL or opaque src
  }
  return undefined;
}

function collectChildIframes(refsByKey: ReadonlyMap<string, Element>): ChildIframeInfo[] {
  const iframes: ChildIframeInfo[] = [];
  const childCount = (() => {
    try {
      return window.length;
    } catch {
      return 0;
    }
  })();

  for (const [ref, el] of refsByKey.entries()) {
    if (el.tagName !== "IFRAME") continue;
    const iframe = el as HTMLIFrameElement;
    let childIndex = -1;
    try {
      const cw = iframe.contentWindow;
      if (cw) {
        for (let i = 0; i < childCount; i += 1) {
          if (window[i] === cw) {
            childIndex = i;
            break;
          }
        }
      }
    } catch {
      // Unmatched child window
    }

    const src = iframe.src || iframe.getAttribute("src") || "";
    let sameOrigin = false;
    try {
      sameOrigin = Boolean(iframe.contentDocument);
    } catch {
      sameOrigin = false;
    }

    const origin = parseHttpOrigin(src);
    iframes.push({
      ref,
      childIndex,
      src,
      ...(origin ? { origin } : {}),
      sameOrigin,
    });
  }
  return iframes;
}

const USER_STOPPED: CommandError = { code: "TAB_NOT_FOUND", message: "User stopped sharing this tab." };

function createRuntime(): LoopinPageRuntime {
  let injected: PlaywrightInjectedScriptInstance | null = null;
  let lastRefs = new Map<string, Element>();
  let stopGeneration = 0;
  const stopListeners = new Set<() => void>();
  let stopReason: CommandError = USER_STOPPED;
  const noteStopped = (reason: CommandError = USER_STOPPED) => {
    stopGeneration += 1;
    stopReason = reason;
    for (const listener of stopListeners) listener();
  };
  /**
   * Resolves after `ms`, or as soon as the user stops sharing. One timer, not a polling loop:
   * browsers slow chained timers in background tabs down to one a minute.
   */
  const sleepUnlessStopped = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        stopListeners.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      stopListeners.add(finish);
    });
  const stopped = () => ({ ok: false as const, error: stopReason });
  /** Waits for the cursor to show what comes next; returns whether sharing ended meanwhile. */
  const stoppedDuring = async (motion: Promise<void>): Promise<boolean> => {
    const startGen = stopGeneration;
    await motion;
    return stopGeneration !== startGen;
  };
  const snapshots = createSnapshotCapture();
  const isSubframe = (() => {
    try {
      return window !== window.top;
    } catch {
      return true;
    }
  })();

  // Only the top frame on `"chosen"` hosts mounts the top status bar with a Stop button.
  const indicator = createPageIndicator(
    !isSubframe && __LOOPIN_TAB_SHARING__ === "chosen"
      ? () => noteStopped()
      : undefined,
    { subframe: isSubframe },
  );

  const getInjected = (): PlaywrightInjectedScriptInstance => {
    if (!injected) {
      injected = new InjectedScript(window, {
        isUnderTest: false,
        sdkLanguage: "javascript",
        testIdAttributeName: "data-testid",
        stableRafCount: 1,
        browserName: detectEngine(),
        customEngines: [],
      });
    }
    return injected;
  };

  const resolveRef = (ref: string): HTMLElement | null => {
    const el = lastRefs.get(ref);
    if (!el || !el.isConnected) return null;
    return el as HTMLElement;
  };

  const notFound = (ref: string): { ok: false; error: CommandError } => ({
    ok: false,
    error: {
      code: "ELEMENT_NOT_FOUND",
      message: `Ref "${ref}" not found or detached from page. Capture a fresh browser_snapshot first.`,
    },
  });

  const captureAriaFrame = (
    frameSeq: number,
    options?: PageSnapshotOptions | null,
  ):
    | { ok: true; yaml: string; iframes: ChildIframeInfo[]; scopedModal?: string }
    | { ok: false; error: CommandError } => {
    if (!document.body) {
      lastRefs = new Map();
      return {
        ok: true,
        yaml: "",
        iframes: [] as ChildIframeInfo[],
      };
    }

    const selector = options?.selector?.trim() || null;
    let roots: Element[] = [document.body];
    let scoped = false;
    let scopedModal: string | undefined;

    if (selector) {
      try {
        const matched = Array.from(document.querySelectorAll(selector));
        if (matched.length === 0) {
          return {
            ok: false,
            error: {
              code: "ELEMENT_NOT_FOUND",
              message: `No element matched snapshot selector ${JSON.stringify(selector)}.`,
            },
          };
        }
        roots = matched;
        scoped = true;
      } catch (err) {
        return {
          ok: false,
          error: {
            code: "EXECUTION_FAILED",
            message: `Invalid CSS selector ${JSON.stringify(selector)}: ${err instanceof Error ? err.message : String(err)}`,
          },
        };
      }
    } else if (!isSubframe && !options?.full) {
      const modal = findTopmostVisibleModal(document);
      if (modal) {
        roots = [modal.element];
        scoped = true;
        scopedModal = modal.label ?? "dialog";
      }
    }

    const inj = getInjected();
    const rawRefs = new Set<string>();
    const scopedRefs = new Map<string, Element>();
    const prefix = frameSeq > 0 ? `f${frameSeq}` : "";
    const yamlBlocks: string[] = [];

    const collectRefs = (refs: Map<Element, string>) => {
      for (const [k, v] of refs.entries()) {
        if (typeof v === "string" && k instanceof Element) {
          rawRefs.add(v);
          scopedRefs.set(prefix + v, k);
        } else if (typeof k === "string" && (v as unknown) instanceof Element) {
          rawRefs.add(k);
          scopedRefs.set(prefix + k, v as unknown as Element);
        }
      }
    };

    if (!scoped && roots.length === 1 && roots[0] === document.body) {
      const { ariaSnapshot, refs } = inj.ariaSnapshotForRecorder();
      collectRefs(refs);
      yamlBlocks.push(ariaSnapshot);
    } else {
      for (const root of roots) {
        const chunk = inj.ariaSnapshot(root, { mode: "ai" });
        if (inj._lastAriaSnapshotForQuery?.refs) {
          collectRefs(inj._lastAriaSnapshotForQuery.refs);
        }
        if (chunk.trim()) yamlBlocks.push(chunk);
      }
    }

    // Preserve connected refs outside the scope so scoped/modal snapshots never invalidate
    // earlier valid refs on the rest of the page.
    if (scoped) {
      const merged = new Map<string, Element>();
      for (const [ref, el] of lastRefs.entries()) {
        if (el.isConnected) merged.set(ref, el);
      }
      for (const [ref, el] of scopedRefs.entries()) {
        merged.set(ref, el);
      }
      lastRefs = merged;
    } else {
      lastRefs = scopedRefs;
    }

    const combined = yamlBlocks.join("\n");
    const yaml = annotateSnapshotHints(prefixYamlRefs(combined, frameSeq, rawRefs), scopedRefs);
    return {
      ok: true,
      yaml,
      iframes: collectChildIframes(scopedRefs),
      ...(scopedModal ? { scopedModal } : {}),
    };
  };

  return {
    version: PAGE_RUNTIME_VERSION,
    snapshot(onlyInteractive, includePatterns, showIndicator = true, options = null) {
      const captured = captureAriaFrame(0, options);
      if (!captured.ok) return captured;
      const filtered = filterPlaywrightSnapshot(pruneSnapshotNoise(captured.yaml), {
        onlyInteractive,
        includePatterns: includePatterns ?? undefined,
        compact: options?.compact,
        depth: options?.depth ?? undefined,
      });
      if (showIndicator) {
        indicator.showActivity({ kind: "query", label: "Reading page" });
      }
      const note = captured.scopedModal
        ? `Scoped to modal dialog ${JSON.stringify(captured.scopedModal)} (pass --full to include the background page).`
        : undefined;
      return {
        ok: true,
        result: {
          type: "snapshot",
          url: window.location.href,
          title: document.title,
          yaml: filtered || "- document: (empty)",
          ...(note ? { note } : {}),
        },
      };
    },

    snapshotFrame(frameSeq, showIndicator = false, options = null) {
      const captured = captureAriaFrame(frameSeq, frameSeq === 0 ? options : null);
      if (!captured.ok) return captured;
      if (showIndicator && !isSubframe) {
        indicator.showActivity({ kind: "query", label: "Reading page" });
      }
      return {
        ok: true,
        frame: {
          url: window.location.href,
          title: document.title,
          yaml: captured.yaml,
          framePath: computeFramePath(),
          iframes: captured.iframes,
          ...(captured.scopedModal ? { scopedModal: captured.scopedModal } : {}),
        },
      };
    },

    async click(ref, doubleClick, label, selector) {
      let target: HTMLElement | null = null;
      if (ref) {
        target = resolveRef(ref);
        if (!target) return notFound(ref);
      } else if (selector) {
        try {
          const matched = document.querySelector(selector);
          target = matched instanceof HTMLElement ? matched : null;
        } catch (err) {
          return {
            ok: false,
            error: {
              code: "EXECUTION_FAILED",
              message: `Invalid CSS selector ${JSON.stringify(selector)}: ${err instanceof Error ? err.message : String(err)}`,
            },
          };
        }
        if (!target) {
          return {
            ok: false,
            error: {
              code: "ELEMENT_NOT_FOUND",
              message: `No element matched CSS selector ${JSON.stringify(selector)}.`,
            },
          };
        }
      } else {
        return {
          ok: false,
          error: {
            code: "INVALID_COMMAND",
            message: "Either ref or selector is required for click.",
          },
        };
      }
      target.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      if (await stoppedDuring(indicator.pointAt(target, {
        kind: "mutation",
        label: label || (doubleClick ? "Double-clicking" : "Clicking"),
        ripple: doubleClick ? "double" : "single",
      }))) return stopped();
      target.focus({ preventScroll: true });
      target.click();
      if (doubleClick) {
        target.click();
        target.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
      }
      return { ok: true };
    },

    async hover(ref, label) {
      const target = resolveRef(ref);
      if (!target) return notFound(ref);
      target.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      if (await stoppedDuring(indicator.pointAt(target, {
        kind: "query",
        label: label || "Hovering",
      }))) return stopped();
      const rect = target.getBoundingClientRect();
      const init: MouseEventInit = {
        bubbles: true,
        cancelable: true,
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height / 2,
      };
      target.dispatchEvent(new PointerEvent("pointerover", init));
      target.dispatchEvent(new PointerEvent("pointerenter", { ...init, bubbles: false }));
      target.dispatchEvent(new MouseEvent("mouseover", init));
      target.dispatchEvent(new MouseEvent("mouseenter", { ...init, bubbles: false }));
      target.dispatchEvent(new MouseEvent("mousemove", init));
      return { ok: true };
    },

    async drag(startRef, endRef, label) {
      const start = resolveRef(startRef);
      if (!start) return notFound(startRef);
      const end = resolveRef(endRef);
      if (!end) return notFound(endRef);

      start.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      if (await stoppedDuring(indicator.dragBetween(start, end, label || "Dragging"))) return stopped();
      const dataTransfer = new DataTransfer();
      start.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer }));
      end.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      end.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer }));
      end.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer }));
      end.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer }));
      start.dispatchEvent(new DragEvent("dragend", { bubbles: true, cancelable: true, dataTransfer }));
      return { ok: true };
    },

    async selectOption(ref, values, label) {
      const target = resolveRef(ref);
      if (!target) return notFound(ref);
      if (!(target instanceof HTMLSelectElement)) {
        return {
          ok: false,
          error: {
            code: "EXECUTION_FAILED",
            message: `Ref "${ref}" is <${target.tagName.toLowerCase()}>, not a <select> dropdown.`,
          },
        };
      }
      target.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      if (await stoppedDuring(indicator.pointAt(target, {
        kind: "mutation",
        label: label || "Selecting option",
      }))) return stopped();
      const wanted = new Set(values);
      let matched = 0;
      let firstMatchedValue: string | null = null;
      for (const opt of Array.from(target.options)) {
        const shouldSelect = wanted.has(opt.value) || wanted.has(opt.text.trim());
        opt.selected = shouldSelect;
        if (shouldSelect) {
          if (firstMatchedValue === null) firstMatchedValue = opt.value;
          matched += 1;
        }
      }
      if (matched === 0 && values.length > 0) {
        return {
          ok: false,
          error: {
            code: "ELEMENT_NOT_FOUND",
            message: `No option matching [${values.join(", ")}] found in dropdown "${ref}".`,
          },
        };
      }
      if (!target.multiple && firstMatchedValue !== null) {
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
        if (setter) setter.call(target, firstMatchedValue);
        else target.value = firstMatchedValue;
      }
      target.dispatchEvent(new Event("input", { bubbles: true }));
      target.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true };
    },

    async type(ref, text, submit, slowly, label) {
      const target = resolveRef(ref);
      if (!target) return notFound(ref);
      target.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      if (await stoppedDuring(indicator.pointAt(target, {
        kind: "mutation",
        label: label || "Typing",
        keepActive: slowly,
      }))) return stopped();
      target.focus({ preventScroll: true });

      try {
        const setNativeValue = (el: HTMLInputElement | HTMLTextAreaElement, val: string): void => {
          const proto =
            el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
          if (setter) setter.call(el, val);
          else el.value = val;
        };

        if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
          if (slowly) {
            let current = target.value;
            for (const ch of text) {
              target.dispatchEvent(new KeyboardEvent("keydown", { key: ch, bubbles: true, cancelable: true }));
              current += ch;
              setNativeValue(target, current);
              target.dispatchEvent(new InputEvent("input", { bubbles: true, data: ch }));
              target.dispatchEvent(new KeyboardEvent("keyup", { key: ch, bubbles: true, cancelable: true }));
            }
          } else {
            setNativeValue(target, text);
            target.dispatchEvent(new InputEvent("input", { bubbles: true, data: text }));
          }
          target.dispatchEvent(new Event("change", { bubbles: true }));
        } else if (target.isContentEditable) {
          target.textContent = slowly ? `${target.textContent ?? ""}${text}` : text;
          target.dispatchEvent(new InputEvent("input", { bubbles: true, data: text }));
        } else {
          return {
            ok: false,
            error: {
              code: "EXECUTION_FAILED",
              message: `Ref "${ref}" (<${target.tagName.toLowerCase()}>) is not editable.`,
            },
          };
        }

        if (submit) {
          target.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }),
          );
          target.dispatchEvent(
            new KeyboardEvent("keyup", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }),
          );
          if ((target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) && target.form) {
            if (typeof target.form.requestSubmit === "function") target.form.requestSubmit();
            else target.form.submit();
          }
        }
        return { ok: true };
      } finally {
        if (slowly) indicator.finishActivity();
      }
    },

    async fillForm(fields, label) {
      indicator.showActivity({
        kind: "mutation",
        label: label || `Filling ${fields.length} field${fields.length === 1 ? "" : "s"}`,
      });
      const setNativeInputValue = (el: HTMLInputElement | HTMLTextAreaElement, val: string): void => {
        const proto =
          el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        if (setter) setter.call(el, val);
        else el.value = val;
      };

      for (const field of fields) {
        const target = resolveRef(field.ref);
        if (!target) return notFound(field.ref);
        target.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });

        if (field.type === "checkbox" || field.type === "radio") {
          const wantChecked =
            typeof field.value === "boolean"
              ? field.value
              : String(field.value).trim().toLowerCase() !== "false";
          if (target instanceof HTMLInputElement && (target.type === "checkbox" || target.type === "radio")) {
            if (target.checked !== wantChecked) {
              target.focus({ preventScroll: true });
              target.click();
            }
          } else {
            const current = target.getAttribute("aria-checked") === "true";
            if (current !== wantChecked) {
              target.focus({ preventScroll: true });
              target.click();
            }
          }
          continue;
        }

        if (field.type === "combobox") {
          if (!(target instanceof HTMLSelectElement)) {
            return {
              ok: false,
              error: {
                code: "EXECUTION_FAILED",
                message: `Ref "${field.ref}" is <${target.tagName.toLowerCase()}>, not a <select> dropdown.`,
              },
            };
          }
          const want = String(field.value);
          let matchedValue: string | null = null;
          for (const opt of Array.from(target.options)) {
            if (opt.value === want || opt.text.trim() === want) {
              opt.selected = true;
              matchedValue = opt.value;
              break;
            }
          }
          if (matchedValue === null) {
            return {
              ok: false,
              error: {
                code: "ELEMENT_NOT_FOUND",
                message: `No option matching ${JSON.stringify(want)} found in dropdown "${field.ref}".`,
              },
            };
          }
          const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
          if (setter) setter.call(target, matchedValue);
          else target.value = matchedValue;
          target.dispatchEvent(new Event("input", { bubbles: true }));
          target.dispatchEvent(new Event("change", { bubbles: true }));
          continue;
        }

        // textbox or slider
        const strVal = String(field.value);
        target.focus({ preventScroll: true });
        if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
          setNativeInputValue(target, strVal);
          target.dispatchEvent(new InputEvent("input", { bubbles: true, data: strVal }));
          target.dispatchEvent(new Event("change", { bubbles: true }));
        } else if (target.isContentEditable) {
          target.textContent = strVal;
          target.dispatchEvent(new InputEvent("input", { bubbles: true, data: strVal }));
        } else {
          return {
            ok: false,
            error: {
              code: "EXECUTION_FAILED",
              message: `Ref "${field.ref}" (<${target.tagName.toLowerCase()}>) is not editable.`,
            },
          };
        }
      }
      return { ok: true };
    },

    async pressKey(key) {
      const active = (document.activeElement as HTMLElement | null) ?? document.body;
      indicator.showActivity({ kind: "mutation", label: `Pressing ${key}` });
      const init: KeyboardEventInit = { key, bubbles: true, cancelable: true };
      active.dispatchEvent(new KeyboardEvent("keydown", init));
      active.dispatchEvent(new KeyboardEvent("keypress", init));
      active.dispatchEvent(new KeyboardEvent("keyup", init));
      return { ok: true };
    },

    async waitFor(timeSec, text, textGone) {
      const startGen = stopGeneration;
      const waitLabel = text
        ? `Waiting for "${text.slice(0, 18)}${text.length > 18 ? "…" : ""}"`
        : textGone
          ? "Waiting for text to clear"
          : "Waiting…";
      indicator.showActivity({ kind: "query", label: waitLabel, keepActive: true });

      try {
        if (!text && !textGone) {
          if (timeSec !== null && timeSec > 0) {
            await sleepUnlessStopped(Math.min(30_000, timeSec * 1_000));
            if (stopGeneration !== startGen) return stopped();
          }
          return { ok: true };
        }
        const timeoutSec = timeSec !== null && timeSec > 0 ? Math.min(30, timeSec) : 8;
        const deadline = Date.now() + timeoutSec * 1_000;
        const bodyHas = (needle: string): boolean => (document.body?.innerText || "").includes(needle);

        if (textGone) {
          while (bodyHas(textGone)) {
            if (stopGeneration !== startGen) return stopped();
            if (Date.now() > deadline) {
              return {
                ok: false,
                error: {
                  code: "COMMAND_TIMEOUT",
                  message: `Timed out after ${timeoutSec}s waiting for text to disappear: "${textGone}"`,
                },
              };
            }
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
        }

        if (text) {
          while (!bodyHas(text)) {
            if (stopGeneration !== startGen) return stopped();
            if (Date.now() > deadline) {
              return {
                ok: false,
                error: {
                  code: "COMMAND_TIMEOUT",
                  message: `Timed out after ${timeoutSec}s waiting for text to appear: "${text}"`,
                },
              };
            }
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
        }

        return { ok: true };
      } finally {
        if (stopGeneration === startGen) {
          indicator.finishActivity();
        }
      }
    },

    hasText(needle) {
      return (document.body?.innerText || "").includes(needle);
    },

    hasFocus() {
      const active = document.activeElement;
      return Boolean(
        document.hasFocus() &&
          active &&
          active !== document.body &&
          active !== document.documentElement &&
          active.tagName !== "IFRAME",
      );
    },

    historyNav(direction) {
      indicator.showActivity({
        kind: "mutation",
        label: direction === "back" ? "Going back" : "Going forward",
      });
      if (direction === "back") window.history.back();
      else window.history.forward();
      return { ok: true };
    },

    async captureEvaluation(ref, label, described) {
      const target = ref ? resolveRef(ref) : null;
      if (ref && !target) return notFound(ref);
      const activity = { kind: "mutation" as const, label: label || "Running script", hasScriptDescription: described };
      if (!target) indicator.showActivity(activity);
      else if (await stoppedDuring(indicator.pointAt(target, activity))) return stopped();
      return { ok: true, ...snapshots.capture(target) };
    },

    queryElements(documentId, selector, all) {
      return { ok: true, ids: snapshots.query(documentId, selector, all) };
    },

    actOnElement(documentId, id, action) {
      return { ok: true, value: snapshots.act(documentId, id, action) };
    },

    highlight(documentId, changes) {
      snapshots.highlight(documentId, changes);
      return { ok: true };
    },

    async evaluate(fnSource, ref, label, described) {
      if (!evaluateJsInJs) {
        return { ok: false, error: { code: "EVAL_ERROR", message: "Live evaluation is disabled." } };
      }
      let args: unknown[] = [];
      let target: HTMLElement | null = null;
      if (ref) {
        target = resolveRef(ref);
        if (!target) return notFound(ref);
        args = [target];
      }

      const activity = {
        kind: "mutation" as const,
        label: label || "Running script",
        hasScriptDescription: described,
        keepActive: true,
      };
      if (!target) indicator.showActivity(activity);
      else if (await stoppedDuring(indicator.pointAt(target, activity))) return stopped();

      try {
        const result = await evaluateJsInJs(
          fnSource,
          args,
          window as unknown as Record<string, unknown>,
        );
        let valueJson: string;
        if (result === undefined) {
          valueJson = "undefined";
        } else {
          try {
            valueJson = JSON.stringify(result, null, 2) ?? "undefined";
          } catch {
            valueJson = String(result);
          }
        }
        return { ok: true, valueJson };
      } catch (err) {
        return {
          ok: false,
          error: {
            code: "EVAL_ERROR",
            message: err instanceof Error ? err.message : String(err),
          },
        };
      } finally {
        indicator.finishActivity();
      }
    },

    async prepareElementCapture(ref) {
      const target = resolveRef(ref);
      if (!target) return notFound(ref);
      // Center an element that fits on screen; otherwise show as much of it as fits, from its start.
      const before = target.getBoundingClientRect();
      const fits = visibleArea();
      target.scrollIntoView({
        block: before.height <= fits.bottom - fits.top ? "center" : "start",
        inline: before.width <= fits.right - fits.left ? "center" : "start",
        behavior: "instant",
      });
      // Scroll handlers run on the next frame and may move the element (a header that collapses).
      await framesRendered(2);

      const rect = target.getBoundingClientRect();
      let visible: Box = { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
      for (const box of [visibleArea(), ...clippingBoxes(target)]) visible = intersect(visible, box);
      if (visible.right - visible.left < 1 || visible.bottom - visible.top < 1) {
        return {
          ok: false,
          error: {
            code: "EXECUTION_FAILED",
            message: `Ref "${ref}" (<${target.tagName.toLowerCase()}>) has no visible area to capture.`,
          },
        };
      }
      // A capture shows the visual viewport: under pinch zoom, a panned part of the layout viewport.
      const visual = window.visualViewport;
      const scale = visual?.scale ?? 1;
      const origin = { x: visual?.offsetLeft ?? 0, y: visual?.offsetTop ?? 0 };
      return {
        ok: true,
        capture: {
          clip: {
            x: visible.left - origin.x,
            y: visible.top - origin.y,
            width: visible.right - visible.left,
            height: visible.bottom - visible.top,
          },
          viewport: { width: window.innerWidth / scale, height: window.innerHeight / scale },
          truncated:
            visible.left > rect.left ||
            visible.top > rect.top ||
            visible.right < rect.right ||
            visible.bottom < rect.bottom,
        },
      };
    },

    getIframeViewportBox(ref) {
      const target = resolveRef(ref);
      if (!target) return notFound(ref);
      const rect = target.getBoundingClientRect();
      const style = getComputedStyle(target);
      const layoutWidth = target.offsetWidth || rect.width;
      const layoutHeight = target.offsetHeight || rect.height;
      const scaleX = layoutWidth > 0 ? rect.width / layoutWidth : 1;
      const scaleY = layoutHeight > 0 ? rect.height / layoutHeight : 1;
      const borderLeft = parseFloat(style.borderLeftWidth) || 0;
      const borderTop = parseFloat(style.borderTopWidth) || 0;
      const padLeft = parseFloat(style.paddingLeft) || 0;
      const padTop = parseFloat(style.paddingTop) || 0;
      const borderRight = parseFloat(style.borderRightWidth) || 0;
      const borderBottom = parseFloat(style.borderBottomWidth) || 0;
      const padRight = parseFloat(style.paddingRight) || 0;
      const padBottom = parseFloat(style.paddingBottom) || 0;

      const contentBox: Box = {
        left: rect.left + (borderLeft + padLeft) * scaleX,
        top: rect.top + (borderTop + padTop) * scaleY,
        right: rect.right - (borderRight + padRight) * scaleX,
        bottom: rect.bottom - (borderBottom + padBottom) * scaleY,
      };
      let visible: Box = contentBox;
      for (const box of [visibleArea(), ...clippingBoxes(target)]) visible = intersect(visible, box);
      const visual = window.visualViewport;
      const scale = visual?.scale ?? 1;
      const origin = { x: visual?.offsetLeft ?? 0, y: visual?.offsetTop ?? 0 };
      return {
        ok: true,
        box: {
          contentOrigin: {
            x: contentBox.left - origin.x,
            y: contentBox.top - origin.y,
          },
          visible: {
            x: visible.left - origin.x,
            y: visible.top - origin.y,
            width: Math.max(0, visible.right - visible.left),
            height: Math.max(0, visible.bottom - visible.top),
          },
          viewport: { width: window.innerWidth / scale, height: window.innerHeight / scale },
        },
      };
    },

    indicate(kind, label, described) {
      indicator.showActivity({ kind, label, hasScriptDescription: described });
      return { ok: true };
    },

    done(label) {
      indicator.markDone(label);
      return { ok: true };
    },

    syncRecent(kind, at, label, described) {
      indicator.syncRecent({ kind, at, label, hasScriptDescription: described });
      return { ok: true };
    },

    setOverlayHidden(hidden) {
      indicator.setHidden(hidden);
      return { ok: true };
    },

    isOnSite(hosts) {
      // A frame without a URL of its own (`about:blank`, `srcdoc`) has the origin of its creator.
      return isOnHosts(window.origin === "null" ? window.location.href : window.origin, hosts);
    },

    stopActions(reason) {
      noteStopped(reason);
      indicator.finishActivity();
      // A screenshot that was interrupted can no longer bring the overlay back itself.
      indicator.setHidden(false);
      return { ok: true };
    },

    destroyOverlay(farewell) {
      noteStopped();
      indicator.destroy();
      if (farewell && !isSubframe) showFarewell(farewell);
      return { ok: true };
    },
  };
}

if (typeof window !== "undefined" && window.__loopin?.version !== PAGE_RUNTIME_VERSION) {
  window.__loopin?.destroyOverlay?.();
  window.__loopin = createRuntime();
}
