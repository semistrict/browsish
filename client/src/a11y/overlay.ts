import {
  type A11yActionKind,
  AX_FLAG_CHECKED,
  AX_FLAG_CHECKED_MIXED,
  AX_FLAG_DISABLED,
  AX_FLAG_EXPANDED,
  AX_FLAG_FOCUSABLE,
  AX_FLAG_HAS_EXPANDED,
  AX_FLAG_MODAL,
  AX_FLAG_MULTILINE,
  AX_FLAG_PRESSED,
  AX_FLAG_READONLY,
  AX_FLAG_REQUIRED,
  AX_FLAG_SELECTED,
  type AxNode,
} from "../bvs/types";

const SELF_NAMED_ROLES = new Set([
  "button",
  "link",
  "heading",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "textbox",
  "searchbox",
  "combobox",
  "slider",
  "img",
  "image",
]);

const CONTAINER_ROLES = new Set([
  "RootWebArea",
  "document",
  "main",
  "navigation",
  "banner",
  "contentinfo",
  "complementary",
  "region",
  "article",
  "section",
  "form",
  "search",
  "list",
  "listitem",
  "table",
  "rowgroup",
  "row",
  "dialog",
  "alertdialog",
  "tablist",
  "tabpanel",
  "menu",
  "menubar",
  "toolbar",
  "group",
  "paragraph",
]);

const VALID_ARIA_ROLES = new Set([
  "alert",
  "alertdialog",
  "application",
  "article",
  "banner",
  "button",
  "cell",
  "checkbox",
  "columnheader",
  "combobox",
  "complementary",
  "contentinfo",
  "definition",
  "dialog",
  "directory",
  "document",
  "feed",
  "figure",
  "form",
  "grid",
  "gridcell",
  "group",
  "heading",
  "img",
  "link",
  "list",
  "listbox",
  "listitem",
  "log",
  "main",
  "marquee",
  "math",
  "menu",
  "menubar",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "navigation",
  "note",
  "option",
  "progressbar",
  "radio",
  "radiogroup",
  "region",
  "row",
  "rowgroup",
  "rowheader",
  "scrollbar",
  "search",
  "searchbox",
  "separator",
  "slider",
  "spinbutton",
  "status",
  "switch",
  "tab",
  "table",
  "tablist",
  "tabpanel",
  "term",
  "textbox",
  "timer",
  "toolbar",
  "tooltip",
  "tree",
  "treegrid",
  "treeitem",
]);

export type A11yActionCallback = (
  backendDomNodeId: number,
  action: A11yActionKind,
  value: string,
) => void;

export class A11yOverlay {
  private root: HTMLElement;
  private treeHost: HTMLElement;
  private politeLive: HTMLElement;
  private assertiveLive: HTMLElement;
  private onAction: A11yActionCallback;
  private suppressFocusEcho = false;
  private lastPoliteText = "";
  private lastAssertiveText = "";
  private nodeCount = 0;
  private treeSeq = 0n;
  private lastScrollActivityMs = 0;
  private pendingUpdate: { treeSeq: bigint; focusedNodeId: number; nodes: AxNode[] } | null = null;
  private flushTimer: number | null = null;
  private idleHandle: number | null = null;

  constructor(root: HTMLElement, onAction: A11yActionCallback) {
    this.root = root;
    this.onAction = onAction;

    this.treeHost = document.createElement("div");
    this.treeHost.className = "a11y-tree-host";

    this.politeLive = document.createElement("div");
    this.politeLive.className = "a11y-live";
    this.politeLive.setAttribute("aria-live", "polite");
    this.politeLive.setAttribute("aria-atomic", "true");

    this.assertiveLive = document.createElement("div");
    this.assertiveLive.className = "a11y-live";
    this.assertiveLive.setAttribute("aria-live", "assertive");
    this.assertiveLive.setAttribute("aria-atomic", "true");

    this.root.replaceChildren(this.treeHost, this.politeLive, this.assertiveLive);
  }

  getStats(): { nodeCount: number; treeSeq: number } {
    return { nodeCount: this.nodeCount, treeSeq: Number(this.treeSeq) };
  }

  /** Marks active scroll/fling so heavy DOM rebuilds defer until scrolling settles. */
  noteScrollActivity(nowMs = performance.now()): void {
    this.lastScrollActivityMs = nowMs;
    if (this.pendingUpdate && this.flushTimer === null && this.idleHandle === null) {
      this.scheduleDeferredFlush();
    }
  }

  update(treeSeq: bigint, focusedNodeId: number, nodes: AxNode[]): void {
    this.treeSeq = treeSeq;
    this.nodeCount = nodes.length;

    const prevFocusedEl = document.activeElement as HTMLElement | null;
    const focusWasInside = !!(prevFocusedEl && this.root.contains(prevFocusedEl));
    if (focusWasInside) {
      this.cancelDeferredFlush();
      this.pendingUpdate = null;
      this.applyUpdate(focusedNodeId, nodes);
      return;
    }

    // Coalesce burst A11yTree snapshots and keep 1,000+-node DOM rebuilds off active scroll frames.
    this.pendingUpdate = { treeSeq, focusedNodeId, nodes };
    this.scheduleDeferredFlush();
  }

  private cancelDeferredFlush(): void {
    if (this.flushTimer !== null) {
      window.clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.idleHandle !== null) {
      const cancelIdle = (
        window as unknown as { cancelIdleCallback?: (id: number) => void }
      ).cancelIdleCallback;
      cancelIdle?.(this.idleHandle);
      this.idleHandle = null;
    }
  }

  private scheduleDeferredFlush(): void {
    if (this.flushTimer !== null || this.idleHandle !== null) return;
    const quietDelayMs = 300;
    const elapsed = performance.now() - this.lastScrollActivityMs;
    const waitMs = Math.max(80, quietDelayMs - elapsed);
    this.flushTimer = window.setTimeout(() => {
      this.flushTimer = null;
      if (!this.pendingUpdate) return;
      const sinceScroll = performance.now() - this.lastScrollActivityMs;
      if (sinceScroll < quietDelayMs) {
        this.scheduleDeferredFlush();
        return;
      }
      const run = () => {
        this.idleHandle = null;
        const next = this.pendingUpdate;
        if (!next) return;
        if (performance.now() - this.lastScrollActivityMs < quietDelayMs) {
          this.scheduleDeferredFlush();
          return;
        }
        this.pendingUpdate = null;
        this.applyUpdate(next.focusedNodeId, next.nodes);
      };
      const reqIdle = (
        window as unknown as {
          requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
        }
      ).requestIdleCallback;
      if (typeof reqIdle === "function") {
        this.idleHandle = reqIdle(run, { timeout: 500 });
      } else {
        run();
      }
    }, waitMs);
  }

  private applyUpdate(focusedNodeId: number, nodes: AxNode[]): void {
    const prevFocusedEl = document.activeElement as HTMLElement | null;
    const focusWasInside = !!(prevFocusedEl && this.root.contains(prevFocusedEl));
    const prevFocusedBackendId = focusWasInside
      ? Number(prevFocusedEl?.dataset.backendDomId ?? 0)
      : 0;

    const byId = new Map<number, AxNode>();
    const childrenMap = new Map<number, AxNode[]>();
    for (const n of nodes) {
      byId.set(n.nodeId, n);
      const list = childrenMap.get(n.parentId);
      if (list) list.push(n);
      else childrenMap.set(n.parentId, [n]);
    }

    const frag = document.createDocumentFragment();
    const elByNodeId = new Map<number, HTMLElement>();
    const elByBackendId = new Map<number, HTMLElement>();
    const politeTexts: string[] = [];
    const assertiveTexts: string[] = [];

    const buildNode = (node: AxNode, parentNode: AxNode | null): HTMLElement | null => {
      // Avoid double-reading StaticText already used as the accessible name of an interactive/heading parent.
      if (
        node.role === "StaticText" &&
        parentNode &&
        SELF_NAMED_ROLES.has(parentNode.role) &&
        parentNode.name.trim().length > 0
      ) {
        return null;
      }

      if (node.live === 1 && node.name.trim()) politeTexts.push(node.name.trim());
      else if (node.live === 2 && node.name.trim()) assertiveTexts.push(node.name.trim());

      const el = this.createSemanticElement(node);
      if (!el) return null;

      el.dataset.axId = String(node.nodeId);
      if (node.backendDomNodeId > 0) {
        el.dataset.backendDomId = String(node.backendDomNodeId);
        elByBackendId.set(node.backendDomNodeId, el);
      }
      elByNodeId.set(node.nodeId, el);

      // Position leaf/interactive nodes to viewport bounds so VoiceOver/NVDA focus halos align on canvas.
      if (node.bounds && !CONTAINER_ROLES.has(node.role)) {
        const [l, t, r, b] = node.bounds;
        const w = Math.max(1, r - l);
        const h = Math.max(1, b - t);
        el.style.position = "absolute";
        el.style.left = `${l}px`;
        el.style.top = `${t}px`;
        el.style.width = `${w}px`;
        el.style.height = `${h}px`;
      }

      const kids = childrenMap.get(node.nodeId);
      if (kids && el.tagName !== "INPUT" && el.tagName !== "TEXTAREA") {
        for (const child of kids) {
          const childEl = buildNode(child, node);
          if (childEl) el.appendChild(childEl);
        }
      }
      return el;
    };

    const roots = childrenMap.get(0) ?? [];
    for (const r of roots) {
      if (r.role === "RootWebArea") {
        if (r.name) this.root.setAttribute("aria-label", r.name);
        const kids = childrenMap.get(r.nodeId) ?? [];
        for (const child of kids) {
          const childEl = buildNode(child, r);
          if (childEl) frag.appendChild(childEl);
        }
      } else {
        const el = buildNode(r, null);
        if (el) frag.appendChild(el);
      }
    }

    this.treeHost.replaceChildren(frag);

    // Update persistent live announcer regions only when text actually changed.
    const nextPolite = politeTexts.join(" ");
    if (nextPolite !== this.lastPoliteText) {
      this.lastPoliteText = nextPolite;
      this.politeLive.textContent = nextPolite;
    }
    const nextAssertive = assertiveTexts.join(" ");
    if (nextAssertive !== this.lastAssertiveText) {
      this.lastAssertiveText = nextAssertive;
      this.assertiveLive.textContent = nextAssertive;
    }

    // Keep keyboard/screen-reader focus synchronized without stealing focus from URL bar or mouse canvas use.
    if (focusWasInside) {
      const target =
        (focusedNodeId > 0 ? elByNodeId.get(focusedNodeId) : undefined) ??
        (prevFocusedBackendId > 0 ? elByBackendId.get(prevFocusedBackendId) : undefined);
      if (target) {
        this.suppressFocusEcho = true;
        try {
          target.focus({ preventScroll: true });
        } finally {
          this.suppressFocusEcho = false;
        }
      }
    }
  }

  private createSemanticElement(node: AxNode): HTMLElement | null {
    const f = node.flags;
    const focusable = (f & AX_FLAG_FOCUSABLE) !== 0;
    const disabled = (f & AX_FLAG_DISABLED) !== 0;
    const checked = (f & AX_FLAG_CHECKED) !== 0;
    const checkedMixed = (f & AX_FLAG_CHECKED_MIXED) !== 0;
    const hasExpanded = (f & AX_FLAG_HAS_EXPANDED) !== 0;
    const expanded = (f & AX_FLAG_EXPANDED) !== 0;
    const selected = (f & AX_FLAG_SELECTED) !== 0;
    const required = (f & AX_FLAG_REQUIRED) !== 0;
    const readonly = (f & AX_FLAG_READONLY) !== 0;
    const multiline = (f & AX_FLAG_MULTILINE) !== 0;
    const pressed = (f & AX_FLAG_PRESSED) !== 0;
    const modal = (f & AX_FLAG_MODAL) !== 0;

    let el: HTMLElement;
    let isNativeInteractive = false;

    switch (node.role) {
      case "heading": {
        const lvl = Math.min(6, Math.max(1, node.headingLevel || 2));
        el = document.createElement(`h${lvl}`);
        el.textContent = node.name;
        break;
      }
      case "link": {
        const a = document.createElement("a");
        a.href = node.href || "#";
        a.textContent = node.name || node.href;
        a.tabIndex = disabled ? -1 : 0;
        el = a;
        isNativeInteractive = true;
        break;
      }
      case "button": {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.textContent = node.name;
        btn.disabled = disabled;
        if (pressed) btn.setAttribute("aria-pressed", "true");
        el = btn;
        isNativeInteractive = true;
        break;
      }
      case "textbox":
      case "searchbox": {
        if (multiline) {
          const ta = document.createElement("textarea");
          ta.value = node.value;
          ta.readOnly = readonly;
          ta.required = required;
          ta.disabled = disabled;
          if (node.name) ta.setAttribute("aria-label", node.name);
          ta.addEventListener("input", () => {
            if (node.backendDomNodeId > 0) {
              this.onAction(node.backendDomNodeId, 2, ta.value);
            }
          });
          el = ta;
        } else {
          const inp = document.createElement("input");
          inp.type = node.role === "searchbox" ? "search" : "text";
          inp.value = node.value;
          inp.readOnly = readonly;
          inp.required = required;
          inp.disabled = disabled;
          if (node.name) inp.setAttribute("aria-label", node.name);
          inp.addEventListener("input", () => {
            if (node.backendDomNodeId > 0) {
              this.onAction(node.backendDomNodeId, 2, inp.value);
            }
          });
          el = inp;
        }
        isNativeInteractive = true;
        break;
      }
      case "checkbox":
      case "radio": {
        const inp = document.createElement("input");
        inp.type = node.role;
        inp.checked = checked;
        if (checkedMixed) inp.indeterminate = true;
        inp.disabled = disabled;
        inp.required = required;
        if (node.name) inp.setAttribute("aria-label", node.name);
        el = inp;
        isNativeInteractive = true;
        break;
      }
      case "navigation":
        el = document.createElement("nav");
        if (node.name) el.setAttribute("aria-label", node.name);
        break;
      case "main":
        el = document.createElement("main");
        if (node.name) el.setAttribute("aria-label", node.name);
        break;
      case "banner":
        el = document.createElement("header");
        if (node.name) el.setAttribute("aria-label", node.name);
        break;
      case "contentinfo":
        el = document.createElement("footer");
        if (node.name) el.setAttribute("aria-label", node.name);
        break;
      case "article":
        el = document.createElement("article");
        if (node.name) el.setAttribute("aria-label", node.name);
        break;
      case "list":
        el = document.createElement("ul");
        if (node.name) el.setAttribute("aria-label", node.name);
        break;
      case "listitem":
        el = document.createElement("li");
        break;
      case "paragraph":
        el = document.createElement("p");
        break;
      case "img":
      case "image":
        el = document.createElement("div");
        el.setAttribute("role", "img");
        el.setAttribute("aria-label", node.name || "image");
        break;
      case "StaticText":
        el = document.createElement("span");
        el.textContent = node.name;
        break;
      default: {
        el = document.createElement("div");
        const lowered = node.role.toLowerCase();
        if (VALID_ARIA_ROLES.has(lowered)) {
          el.setAttribute("role", lowered);
        }
        if (node.name) {
          if (SELF_NAMED_ROLES.has(lowered) || lowered === "status" || lowered === "alert") {
            el.textContent = node.name;
          } else {
            el.setAttribute("aria-label", node.name);
          }
        }
        if (checked) el.setAttribute("aria-checked", "true");
        else if (checkedMixed) el.setAttribute("aria-checked", "mixed");
        if (disabled) el.setAttribute("aria-disabled", "true");
        if (required) el.setAttribute("aria-required", "true");
        if (readonly) el.setAttribute("aria-readonly", "true");
        break;
      }
    }

    if (node.description) {
      el.setAttribute("aria-description", node.description);
    }
    if (hasExpanded) {
      el.setAttribute("aria-expanded", expanded ? "true" : "false");
    }
    if (selected) {
      el.setAttribute("aria-selected", "true");
    }
    if (modal) {
      el.setAttribute("aria-modal", "true");
    }
    if (node.live === 1) {
      el.setAttribute("aria-live", "polite");
    } else if (node.live === 2) {
      el.setAttribute("aria-live", "assertive");
    }

    if (focusable && !isNativeInteractive && !disabled) {
      el.tabIndex = 0;
    }

    if (node.backendDomNodeId > 0 && (focusable || isNativeInteractive)) {
      el.addEventListener("focus", () => {
        if (!this.suppressFocusEcho) {
          this.onAction(node.backendDomNodeId, 0, "");
        }
      });
      if (node.role !== "textbox" && node.role !== "searchbox") {
        el.addEventListener("click", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          this.onAction(node.backendDomNodeId, 1, "");
        });
      }
      if (!isNativeInteractive && focusable) {
        el.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            this.onAction(node.backendDomNodeId, 1, "");
          }
        });
      }
    }

    return el;
  }
}
