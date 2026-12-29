/**
 * Control hints for ARIA snapshot lines.
 *
 * Annotates:
 * 1. Unnamed controls (e.g. icon-only buttons, links, tabs, menuitems) with DOM hints
 *    (`icon:`, `img:`, `data-testid:` / `name:` / `id:`, `in:`).
 * 2. Duplicate-named interactive controls (e.g. 90 identical "Configure" or "Edit" buttons in a
 *    table, or two "Email" textboxes) with disambiguating context (`in:<row/card>` or attribute
 *    hints), including collision-window sliding when rows share a long prefix.
 */

const UNNAMED_HINT_ROLES = new Set([
  "generic",
  "button",
  "link",
  "img",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "tab",
  "checkbox",
  "radio",
  "switch",
  "textbox",
  "searchbox",
  "combobox",
  "slider",
  "spinbutton",
  "option",
]);

const DUPLICATE_HINT_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "checkbox",
  "radio",
  "switch",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "tab",
  "slider",
  "spinbutton",
  "option",
]);

const ROW_CONTAINER_SELECTOR = 'tr, [role="row"], li, [role="listitem"], article, [role="article"], [data-row-key]';
const MAX_ROW_WINDOW_CHARS = 40;
const MAX_TOTAL_HINT_CHARS = 72;

const AUTO_GENERATED_ID =
  /^(?:[0-9a-f]{8,}|[0-9a-f-]{16,}|:?r[0-9a-z]+:?|mui-\d+|radix-.*|headlessui-.*|react-aria-.*|\d+)$/i;

const ICON_CLASS_RE = /^(?:lucide-|fa-|bi-|mdi-|ri-|ti-|heroicon-|icon-)([a-z0-9_-]{2,32})$/i;
const GENERIC_CLASS_RE =
  /^(?:active|hover|focus|hide|hidden|show|open|selected|disabled|clicked|btn|button|primary|secondary|icon|svg|flex|grid|block|inline|sr-only)$/i;

interface ParsedLine {
  raw: string;
  role?: string;
  name: string;
  ref?: string;
  hasTextValue: boolean;
  alreadyHinted: boolean;
}

interface HintParts {
  icon?: string;
  img?: string;
  attr?: string;
  rowFull?: string;
}

function parseSnapshotLine(raw: string): ParsedLine {
  // Find header before `: ` text suffix (outside quoted strings)
  let inQuotes = false;
  let headerEnd = raw.length;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "\\" && inQuotes) {
      i += 1;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && ch === ":" && (i + 1 === raw.length || raw[i + 1] === " ")) {
      headerEnd = i;
      break;
    }
  }

  const header = raw.slice(0, headerEnd);
  const rest = raw.slice(headerEnd);
  const hasTextValue = rest.startsWith(": ") && rest.slice(2).trim().length > 0;

  const roleMatch = /^\s*-\s*([a-zA-Z][\w-]*)/.exec(header);
  const role = roleMatch?.[1];

  const nameMatch = /^\s*-\s*[a-zA-Z][\w-]*\s+"((?:\\.|[^"\\])*)"/.exec(header);
  const name = nameMatch?.[1] ?? "";

  const refMatch = /\[ref=([^\]]+)\]/.exec(header);
  const ref = refMatch?.[1];

  return {
    raw,
    role,
    name,
    ref,
    hasTextValue,
    alreadyHinted: header.includes("[hint="),
  };
}

function cleanToken(value: string | null | undefined, maxLen = 36): string | undefined {
  if (!value) return undefined;
  const clean = value.replace(/\s+/g, " ").trim();
  if (!clean) return undefined;
  return clean.slice(0, maxLen);
}

function extractIconHint(el: Element): string | undefined {
  const useEl = el.querySelector("svg use");
  if (useEl) {
    const href = useEl.getAttribute("href") || useEl.getAttribute("xlink:href") || "";
    const hash = href.lastIndexOf("#");
    const sym = cleanToken(hash >= 0 ? href.slice(hash + 1) : href);
    if (sym && !AUTO_GENERATED_ID.test(sym)) return sym;
  }

  const svg = el.tagName === "SVG" ? el : el.querySelector("svg");
  if (svg) {
    const dataIcon = cleanToken(
      svg.getAttribute("data-icon") || svg.getAttribute("data-lucide") || svg.getAttribute("aria-label"),
    );
    if (dataIcon) return dataIcon;
    const svgId = cleanToken(svg.id);
    if (svgId && !AUTO_GENERATED_ID.test(svgId)) return svgId;
  }

  const candidates = [el, ...Array.from(el.querySelectorAll("svg, i, span")).slice(0, 4)];
  for (const node of candidates) {
    const cls = typeof node.className === "string" ? node.className : node.getAttribute("class") || "";
    for (const token of cls.split(/\s+/)) {
      if (ICON_CLASS_RE.test(token)) return token.slice(0, 32);
    }
  }
  return undefined;
}

function extractImageHint(el: Element): string | undefined {
  const img = el.tagName === "IMG" ? el : el.querySelector("img");
  if (!img) return undefined;
  const alt = cleanToken(img.getAttribute("alt"));
  if (alt) return alt;
  const src = img.getAttribute("src") || "";
  if (!src || src.startsWith("data:") || src.startsWith("blob:")) return undefined;
  try {
    const path = new URL(src, "https://local.invalid").pathname;
    const base = path.split("/").pop() || "";
    const stem = base.replace(/\.[a-z0-9]{1,5}$/i, "");
    if (stem && stem.length >= 2 && stem.length <= 32 && !AUTO_GENERATED_ID.test(stem)) {
      return stem;
    }
  } catch {
    // Ignore malformed src
  }
  return undefined;
}

function extractAttrHint(el: Element, includeClassFallback: boolean): string | undefined {
  const directLabel = cleanToken(el.getAttribute("aria-label") || el.getAttribute("title"));
  if (directLabel && includeClassFallback) return directLabel;

  for (const [attr, prefix] of [
    ["data-testid", "data-testid:"],
    ["data-action", "action:"],
    ["name", "name:"],
    ["id", "id:"],
  ] as const) {
    const val = cleanToken(el.getAttribute(attr));
    if (val && !AUTO_GENERATED_ID.test(val)) return `${prefix}${val}`;
  }

  if (includeClassFallback) {
    const rawClass = typeof el.className === "string" ? el.className.trim() : "";
    if (rawClass) {
      const tokens = rawClass
        .split(/\s+/)
        .filter((t) => t.length >= 2 && t.length <= 32 && !GENERIC_CLASS_RE.test(t) && !AUTO_GENERATED_ID.test(t));
      if (tokens.length > 0 && tokens.length <= 3) {
        const joined = tokens.join(" ");
        if (joined.length <= 36) return joined;
      }
    }
  }
  return undefined;
}

function extractRowContext(el: Element, controlName: string): string | undefined {
  const container = el.parentElement?.closest(ROW_CONTAINER_SELECTOR);
  if (!container || container === el) return undefined;

  let text = "";
  if (container.tagName === "TR") {
    // Prefer cells that don't contain this control (so action buttons like "Configure Remove" don't crowd out the row name).
    const cells = Array.from(container.children).filter(
      (child) => (child.tagName === "TD" || child.tagName === "TH") && !child.contains(el),
    );
    const parts = cells
      .map((cell) => cell.textContent?.replace(/\s+/g, " ").trim() ?? "")
      .filter(Boolean);
    text = parts.join(" · ");
  }

  if (!text) {
    // For cards/listitems/articles, prioritize headings first, then compact container text excluding the control itself.
    const heading = container.querySelector("h1, h2, h3, h4, [role='heading']");
    const headingText = heading && !heading.contains(el) ? heading.textContent?.replace(/\s+/g, " ").trim() : "";
    if (headingText) {
      text = headingText;
    } else {
      const pieces: string[] = [];
      const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const parent = node.parentElement;
        if (!parent || el.contains(parent) || parent.tagName === "BUTTON") continue;
        const t = node.nodeValue?.replace(/\s+/g, " ").trim();
        if (t && t !== controlName) pieces.push(t);
        if (pieces.join(" ").length > 160) break;
      }
      text = pieces.join(" ");
    }
  }

  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized || normalized.toLowerCase() === controlName.toLowerCase()) return undefined;
  return normalized.slice(0, 180);
}

function formatHintParts(parts: HintParts, rowWindow?: string): string | undefined {
  const segments: string[] = [];
  if (parts.icon) segments.push(`icon:${parts.icon}`);
  if (parts.img) segments.push(`img:${parts.img}`);
  if (parts.attr) segments.push(parts.attr);
  const rowText = rowWindow ?? parts.rowFull?.slice(0, MAX_ROW_WINDOW_CHARS).trim();
  if (rowText) segments.push(`in:${rowText}`);
  if (segments.length === 0) return undefined;
  const joined = segments.join("; ");
  return joined.length <= MAX_TOTAL_HINT_CHARS ? joined : `${joined.slice(0, MAX_TOTAL_HINT_CHARS - 1)}…`;
}

function firstDiffIndex(a: string, b: string): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    if (a[i] !== b[i]) return i;
  }
  return len;
}

function disambiguateRowWindow(row: string, differing: number): string {
  if (row.length <= MAX_ROW_WINDOW_CHARS) return row;
  let start = Math.max(0, differing - Math.floor(MAX_ROW_WINDOW_CHARS / 2));
  if (start > 0 && !/\s/.test(row[start - 1] ?? "")) {
    let candidate = start;
    while (candidate < differing && !/\s/.test(row[candidate] ?? "")) candidate += 1;
    while (candidate < differing && /\s/.test(row[candidate] ?? "")) candidate += 1;
    if (candidate < differing) start = candidate;
  }
  start = Math.min(start, Math.max(0, row.length - MAX_ROW_WINDOW_CHARS));
  const slice = row.slice(start, start + MAX_ROW_WINDOW_CHARS).trim();
  return start > 0 ? `…${slice}` : slice;
}

function appendHintToLine(raw: string, hint: string): string {
  // Insert `[hint=...]` right before `: <text>` if present, otherwise at the end of the line.
  let inQuotes = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "\\" && inQuotes) {
      i += 1;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && ch === ":" && (i + 1 === raw.length || raw[i + 1] === " ")) {
      return `${raw.slice(0, i)} [hint=${JSON.stringify(hint)}]${raw.slice(i)}`;
    }
  }
  return `${raw} [hint=${JSON.stringify(hint)}]`;
}

/**
 * Annotates unnamed leaf controls and duplicate-named interactive controls in an ARIA YAML snapshot.
 */
export function annotateSnapshotHints(yaml: string, refsByKey: ReadonlyMap<string, Element>): string {
  if (!yaml || refsByKey.size === 0) return yaml;

  const lines = yaml.split("\n");
  const parsed = lines.map(parseSnapshotLine);

  // Count how many times each (role, name) occurs among interactive ref-bearing controls.
  const nameCounts = new Map<string, number>();
  for (const line of parsed) {
    if (!line.ref || !line.role || !line.name || !DUPLICATE_HINT_ROLES.has(line.role)) continue;
    const key = `${line.role}\0${line.name}`;
    nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
  }

  const entries: Array<{
    index: number;
    groupKey: string;
    parts: HintParts;
    hint?: string;
  }> = [];

  for (let i = 0; i < parsed.length; i += 1) {
    const line = parsed[i]!;
    if (!line.ref || !line.role || line.alreadyHinted) continue;

    const isUnnamedLeaf = !line.name && !line.hasTextValue && UNNAMED_HINT_ROLES.has(line.role);
    const isDuplicateInteractive =
      Boolean(line.name) &&
      DUPLICATE_HINT_ROLES.has(line.role) &&
      (nameCounts.get(`${line.role}\0${line.name}`) ?? 0) > 1;

    if (!isUnnamedLeaf && !isDuplicateInteractive) continue;

    const el = refsByKey.get(line.ref);
    if (!el) continue;

    const parts: HintParts = {
      icon: isUnnamedLeaf ? extractIconHint(el) : undefined,
      img: isUnnamedLeaf ? extractImageHint(el) : undefined,
      attr: extractAttrHint(el, isUnnamedLeaf),
      rowFull: extractRowContext(el, line.name),
    };
    const hint = formatHintParts(parts);
    if (!hint) continue;

    entries.push({
      index: i,
      groupKey: `${line.role}\0${line.name}`,
      parts,
      hint,
    });
  }

  if (entries.length === 0) return yaml;

  // Disambiguate colliding hints that share a (role, name, hint) prefix when full row contexts differ.
  const collisionBuckets = new Map<string, typeof entries>();
  for (const entry of entries) {
    if (!entry.hint || !entry.parts.rowFull) continue;
    const bucketKey = `${entry.groupKey}\0${entry.hint}`;
    const list = collisionBuckets.get(bucketKey);
    if (list) list.push(entry);
    else collisionBuckets.set(bucketKey, [entry]);
  }

  for (const bucket of collisionBuckets.values()) {
    if (bucket.length < 2) continue;
    const uniqueRows = [...new Set(bucket.map((e) => e.parts.rowFull!))];
    if (uniqueRows.length < 2) continue;
    for (let i = 0; i < bucket.length; i += 1) {
      const entry = bucket[i]!;
      const row = entry.parts.rowFull!;
      const other = uniqueRows.find((r) => r !== row) ?? row;
      const diffIdx = firstDiffIndex(row, other);
      const win = disambiguateRowWindow(row, diffIdx);
      entry.hint = formatHintParts(entry.parts, win) ?? entry.hint;
    }
  }

  for (const entry of entries) {
    if (entry.hint) {
      lines[entry.index] = appendHintToLine(lines[entry.index]!, entry.hint);
    }
  }

  return lines.join("\n");
}
