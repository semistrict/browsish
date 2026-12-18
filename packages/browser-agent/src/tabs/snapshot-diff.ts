/**
 * Structural ARIA snapshot compaction and incremental action diffing.
 *
 * Keeps huge real-world DOM snapshots within an agent-friendly context budget so clients
 * never truncate responses into unreadable stubs, and returns compact incremental diffs
 * after in-page actions instead of re-sending hundreds of unchanged DOM lines.
 */

export const DEFAULT_SNAPSHOT_MAX_CHARS = 18_000;
export const FILTERED_SNAPSHOT_MAX_CHARS = 24_000;
export const DEFAULT_DIFF_MAX_CHARS = 12_000;

const MIN_REPEAT_RUN_TO_COLLAPSE = 10;
const KEEP_HEAD_ITEMS = 6;
const KEEP_TAIL_ITEMS = 2;

const PROTECTED_ROLES = new Set([
  "dialog",
  "alertdialog",
  "status",
  "alert",
  "form",
  "navigation",
  "complementary",
  "banner",
  "search",
  "tablist",
  "menu",
  "menubar",
]);

interface TreeNode {
  line: string;
  indent: number;
  role?: string;
  children: TreeNode[];
}

function lineIndent(line: string): number {
  let i = 0;
  while (i < line.length && line.charCodeAt(i) === 32) i += 1;
  return i;
}

function lineRole(line: string): string | undefined {
  const match = /^\s*-\s*([a-zA-Z][\w-]*)/.exec(line);
  return match?.[1];
}

function parseTree(yaml: string): TreeNode[] {
  const roots: TreeNode[] = [];
  const stack: TreeNode[] = [];
  for (const raw of yaml.split("\n")) {
    if (raw.trim() === "") continue;
    const indent = lineIndent(raw);
    const node: TreeNode = { line: raw, indent, role: lineRole(raw), children: [] };
    while (stack.length > 0 && stack[stack.length - 1]!.indent >= indent) {
      stack.pop();
    }
    const parent = stack[stack.length - 1];
    if (parent) parent.children.push(node);
    else roots.push(node);
    stack.push(node);
  }
  return roots;
}

function collapseSiblingRuns(nodes: TreeNode[]): TreeNode[] {
  const out: TreeNode[] = [];
  let i = 0;
  while (i < nodes.length) {
    const start = nodes[i]!;
    const role = start.role;
    if (!role || PROTECTED_ROLES.has(role)) {
      out.push({ ...start, children: collapseSiblingRuns(start.children) });
      i += 1;
      continue;
    }
    let j = i + 1;
    while (j < nodes.length && nodes[j]!.role === role && nodes[j]!.indent === start.indent) {
      j += 1;
    }
    const runLen = j - i;
    if (runLen > MIN_REPEAT_RUN_TO_COLLAPSE) {
      for (let k = i; k < i + KEEP_HEAD_ITEMS; k += 1) {
        const item = nodes[k]!;
        out.push({ ...item, children: collapseSiblingRuns(item.children) });
      }
      const omitted = runLen - KEEP_HEAD_ITEMS - KEEP_TAIL_ITEMS;
      out.push({
        line: `${" ".repeat(start.indent)}- ... (${omitted} more ${role} items omitted; filter page, use onlyInteractive/includePatterns, or browser_evaluate)`,
        indent: start.indent,
        children: [],
      });
      for (let k = j - KEEP_TAIL_ITEMS; k < j; k += 1) {
        const item = nodes[k]!;
        out.push({ ...item, children: collapseSiblingRuns(item.children) });
      }
    } else {
      for (let k = i; k < j; k += 1) {
        const item = nodes[k]!;
        out.push({ ...item, children: collapseSiblingRuns(item.children) });
      }
    }
    i = j;
  }
  return out;
}

function flattenTree(nodes: TreeNode[]): string[] {
  const lines: string[] = [];
  const walk = (node: TreeNode): void => {
    lines.push(node.line);
    for (const child of node.children) walk(child);
  };
  for (const root of nodes) walk(root);
  return lines;
}

function truncateAtLineBoundary(lines: readonly string[], maxChars: number): { yaml: string; truncated: boolean } {
  const joined = lines.join("\n");
  if (joined.length <= maxChars) return { yaml: joined, truncated: false };

  const kept: string[] = [];
  let chars = 0;
  const reserve = 160;
  const budget = Math.max(512, maxChars - reserve);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (chars + line.length + 1 > budget && kept.length > 0) {
      const omitted = lines.length - i;
      kept.push(
        `# ... (${omitted} more lines omitted to stay within context budget; use browser_snapshot with onlyInteractive/includePatterns, or browser_evaluate)`,
      );
      return { yaml: kept.join("\n"), truncated: true };
    }
    kept.push(line);
    chars += line.length + 1;
  }
  return { yaml: kept.join("\n"), truncated: false };
}

export interface CompactSnapshotResult {
  yaml: string;
  compacted: boolean;
}

/**
 * Compacts an oversized ARIA snapshot structurally so it stays within `maxChars`.
 * Snapshots already within `maxChars` are returned untouched.
 */
export function compactSnapshotYaml(
  yaml: string,
  maxChars = DEFAULT_SNAPSHOT_MAX_CHARS,
): CompactSnapshotResult {
  if (yaml.length <= maxChars) return { yaml, compacted: false };
  const collapsed = collapseSiblingRuns(parseTree(yaml));
  const lines = flattenTree(collapsed);
  const { yaml: bounded } = truncateAtLineBoundary(lines, maxChars);
  return { yaml: bounded, compacted: true };
}

export interface DiffSnapshotResult {
  yaml: string;
  isDiff: boolean;
  unchanged: boolean;
}

/**
 * Computes a concise structural diff from `prevYaml` to `nextYaml` for post-action responses.
 *
 * Returns valid ARIA YAML containing only changed/added lines (plus ancestor path context
 * and elision comments) so element `[ref=...]` tokens stay directly actionable. Falls back
 * to a compacted full snapshot when the majority of the page changed.
 */
export function diffSnapshotYaml(
  prevYaml: string,
  nextYaml: string,
  maxDiffChars = DEFAULT_DIFF_MAX_CHARS,
  fullMaxChars = DEFAULT_SNAPSHOT_MAX_CHARS,
): DiffSnapshotResult {
  if (prevYaml === nextYaml) {
    return {
      yaml: "# (no page changes — existing refs remain valid)",
      isDiff: true,
      unchanged: true,
    };
  }

  const prevLines = prevYaml.split("\n").filter((l) => l.trim() !== "");
  const nextLines = nextYaml.split("\n").filter((l) => l.trim() !== "");

  // Fast common prefix & suffix trim (handles modals, drawers, checkbox toggles, form edits in O(N))
  let prefix = 0;
  const minLen = Math.min(prevLines.length, nextLines.length);
  while (prefix < minLen && prevLines[prefix] === nextLines[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    prevLines[prevLines.length - 1 - suffix] === nextLines[nextLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const nextMidStart = prefix;
  const nextMidEnd = nextLines.length - suffix;
  const prevMidStart = prefix;
  const prevMidEnd = prevLines.length - suffix;

  // Build frequency multiset of previous middle lines so unchanged lines inside the middle
  // (e.g. when a sibling item is inserted or removed) aren't all re-emitted.
  const prevCounts = new Map<string, number>();
  for (let i = prevMidStart; i < prevMidEnd; i += 1) {
    const line = prevLines[i]!;
    prevCounts.set(line, (prevCounts.get(line) ?? 0) + 1);
  }

  const changed = new Uint8Array(nextLines.length);
  let changedCount = 0;
  for (let i = nextMidStart; i < nextMidEnd; i += 1) {
    const line = nextLines[i]!;
    const count = prevCounts.get(line) ?? 0;
    if (count > 0) {
      prevCounts.set(line, count - 1);
    } else {
      changed[i] = 1;
      changedCount += 1;
    }
  }

  // Count lines removed from prevMid that had no match in nextMid
  let removedCount = 0;
  const removedSamples: string[] = [];
  for (const [line, count] of prevCounts.entries()) {
    if (count > 0) {
      removedCount += count;
      if (removedSamples.length < 4) removedSamples.push(line.trim());
    }
  }

  // If no added/modified lines remain in nextLines, report removals concisely
  if (changedCount === 0) {
    const summary =
      removedCount > 0
        ? [
            `# (${removedCount} line${removedCount === 1 ? "" : "s"} removed; existing refs for remaining elements stay valid)`,
            ...removedSamples.map((s) => `# removed: ${s.slice(0, 120)}`),
          ].join("\n")
        : "# (no page changes — existing refs remain valid)";
    return { yaml: summary, isDiff: true, unchanged: removedCount === 0 };
  }

  // If the majority of the page changed (e.g. tab switch / major re-render), send a clean compacted full snapshot
  if (nextLines.length > 0 && changedCount / nextLines.length > 0.55) {
    const compacted = compactSnapshotYaml(nextYaml, fullMaxChars);
    return { yaml: compacted.yaml, isDiff: false, unchanged: false };
  }

  // Include ancestor header lines for every changed line so indentation & container context stay intact
  const include = new Uint8Array(nextLines.length);
  const ancestorStack: Array<{ idx: number; indent: number }> = [];
  for (let i = 0; i < nextLines.length; i += 1) {
    const indent = lineIndent(nextLines[i]!);
    while (ancestorStack.length > 0 && ancestorStack[ancestorStack.length - 1]!.indent >= indent) {
      ancestorStack.pop();
    }
    if (changed[i]) {
      for (const anc of ancestorStack) include[anc.idx] = 1;
      include[i] = 1;
    }
    ancestorStack.push({ idx: i, indent });
  }

  const out: string[] = ["# Page changes since previous snapshot (existing unchanged refs remain valid):"];
  let skipped = 0;
  for (let i = 0; i < nextLines.length; i += 1) {
    if (include[i]) {
      if (skipped > 0) {
        out.push(`# ... (${skipped} unchanged line${skipped === 1 ? "" : "s"})`);
        skipped = 0;
      }
      out.push(nextLines[i]!);
    } else {
      skipped += 1;
    }
  }
  if (skipped > 0) {
    out.push(`# ... (${skipped} unchanged line${skipped === 1 ? "" : "s"})`);
  }
  if (removedCount > 0 && changedCount < 10) {
    out.push(`# (${removedCount} previous line${removedCount === 1 ? "" : "s"} removed)`);
  }

  const diffText = out.join("\n");
  // If diff wasn't actually meaningfully smaller than a compacted full snapshot, prefer the full snapshot
  if (diffText.length >= nextYaml.length * 0.85 && nextYaml.length <= fullMaxChars) {
    return { yaml: nextYaml, isDiff: false, unchanged: false };
  }
  const bounded = compactSnapshotYaml(diffText, maxDiffChars);
  return { yaml: bounded.yaml, isDiff: true, unchanged: false };
}
