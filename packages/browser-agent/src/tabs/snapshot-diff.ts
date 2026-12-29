/**
 * Structural ARIA snapshot compaction and incremental multi-hunk action diffing.
 *
 * Keeps huge real-world DOM snapshots within an agent-friendly context budget so clients
 * never truncate responses into unreadable stubs, and returns compact multi-hunk `-`/`+`
 * deltas after in-page actions instead of re-sending hundreds of unchanged DOM lines.
 */

export const DEFAULT_SNAPSHOT_MAX_CHARS = 18_000;
export const FILTERED_SNAPSHOT_MAX_CHARS = 24_000;
export const DEFAULT_DIFF_MAX_CHARS = 12_000;

const MIN_REPEAT_RUN_TO_COLLAPSE = 10;
const KEEP_HEAD_ITEMS = 6;
const KEEP_TAIL_ITEMS = 2;

/** Bounds on Myers line-diff work so pathological huge DOMs stay under a few milliseconds. */
const MAX_MYERS_LINES = 4_000;
const MAX_MYERS_EDIT_DISTANCE = 128;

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
        line: `${" ".repeat(start.indent)}- ... (${omitted} more ${role} items omitted; filter page, use --interactive/--selector/--include, or eval)`,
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
        `# ... (${omitted} more lines omitted to stay within context budget; use --interactive/--selector/--include or eval)`,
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

export interface DiffHunk {
  /** 1-based line number in the previous snapshot where the hunk starts. */
  startLine: number;
  removed: string[];
  added: string[];
}

/**
 * Bounded Myers shortest-edit-script diff on line slices. Returns `null` if the inputs exceed
 * line or edit-distance bounds so the caller can fall back cleanly.
 */
export function computeBoundedLineHunks(
  prevLines: readonly string[],
  nextLines: readonly string[],
): DiffHunk[] | null {
  const n = prevLines.length;
  const m = nextLines.length;
  if (Math.max(n, m) > MAX_MYERS_LINES) return null;

  // Trim identical prefix and suffix before running Myers so common localized edits run in O(1).
  let prefix = 0;
  const minLen = Math.min(n, m);
  while (prefix < minLen && prevLines[prefix] === nextLines[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    prevLines[n - 1 - suffix] === nextLines[m - 1 - suffix]
  ) {
    suffix += 1;
  }

  const a = prevLines.slice(prefix, n - suffix);
  const b = nextLines.slice(prefix, m - suffix);
  const an = a.length;
  const bm = b.length;
  if (an === 0 && bm === 0) return [];
  if (an === 0 || bm === 0) {
    return [{ startLine: prefix + 1, removed: [...a], added: [...b] }];
  }

  const maxD = Math.min(MAX_MYERS_EDIT_DISTANCE, an + bm);
  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  const trace: Int32Array[] = [];
  let foundD = -1;

  for (let d = 0; d <= maxD; d += 1) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)) {
        x = v[offset + k + 1]!;
      } else {
        x = v[offset + k - 1]! + 1;
      }
      let y = x - k;
      while (x < an && y < bm && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;
      if (x >= an && y >= bm) {
        foundD = d;
        break;
      }
    }
    if (foundD >= 0) break;
  }

  if (foundD < 0) return null;

  // Backtrack edit operations on (a, b)
  const edits: Array<{ op: "eq" | "del" | "ins"; oldIdx: number; text: string }> = [];
  let x = an;
  let y = bm;
  for (let d = foundD; d > 0; d -= 1) {
    const prevV = trace[d]!;
    const k = x - y;
    const prevK =
      k === -d || (k !== d && prevV[offset + k - 1]! < prevV[offset + k + 1]!)
        ? k + 1
        : k - 1;
    const prevX = prevV[offset + prevK]!;
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      x -= 1;
      y -= 1;
      edits.push({ op: "eq", oldIdx: prefix + x, text: a[x]! });
    }
    if (x === prevX) {
      y -= 1;
      edits.push({ op: "ins", oldIdx: prefix + x, text: b[y]! });
    } else {
      x -= 1;
      edits.push({ op: "del", oldIdx: prefix + x, text: a[x]! });
    }
  }
  while (x > 0 && y > 0) {
    x -= 1;
    y -= 1;
    edits.push({ op: "eq", oldIdx: prefix + x, text: a[x]! });
  }
  edits.reverse();

  // Group contiguous non-equal operations into hunks
  const hunks: DiffHunk[] = [];
  let current: DiffHunk | null = null;
  for (const edit of edits) {
    if (edit.op === "eq") {
      if (current) {
        hunks.push(current);
        current = null;
      }
      continue;
    }
    if (!current) {
      current = { startLine: edit.oldIdx + 1, removed: [], added: [] };
    }
    if (edit.op === "del") current.removed.push(edit.text);
    else current.added.push(edit.text);
  }
  if (current) hunks.push(current);
  return hunks;
}

function renderMultiHunkDelta(hunks: readonly DiffHunk[]): string {
  const out: string[] = [
    "# Page changes since previous snapshot (existing unchanged refs remain valid):",
  ];
  for (const hunk of hunks) {
    out.push(`@@ line ${hunk.startLine}`);
    for (const line of hunk.removed) out.push(`- ${line}`);
    for (const line of hunk.added) out.push(`+ ${line}`);
  }
  return out.join("\n");
}

export interface DiffSnapshotResult {
  yaml: string;
  isDiff: boolean;
  unchanged: boolean;
}

/**
 * Computes a concise structural delta from `prevYaml` to `nextYaml` for post-action responses
 * and `snapshot --delta`.
 *
 * Uses a bounded Myers multi-hunk `-`/`+` diff when edits are localized, falling back to an
 * O(N) ancestor-contextual diff for large diffs, and falls back to a compacted full snapshot
 * whenever the delta would exceed 70% of the full snapshot size.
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

  // Fast path: bounded multi-hunk Myers diff emits exact `-` / `+` hunks without ancestor bloat.
  const hunks = computeBoundedLineHunks(prevLines, nextLines);
  if (hunks !== null) {
    if (hunks.length === 0) {
      return {
        yaml: "# (no page changes — existing refs remain valid)",
        isDiff: true,
        unchanged: true,
      };
    }
    const addedCount = hunks.reduce((sum, h) => sum + h.added.length, 0);
    const removedCount = hunks.reduce((sum, h) => sum + h.removed.length, 0);
    const hunkDelta = renderMultiHunkDelta(hunks);
    const fullCompacted = compactSnapshotYaml(nextYaml, fullMaxChars).yaml;

    // Emit the multi-hunk delta only when it is meaningfully smaller (<70%) than a full snapshot
    // and the majority of the page wasn't replaced.
    if (
      hunkDelta.length <= maxDiffChars &&
      hunkDelta.length * 10 < fullCompacted.length * 7 &&
      (nextLines.length === 0 || Math.max(addedCount, removedCount) / Math.max(nextLines.length, prevLines.length) <= 0.55)
    ) {
      return { yaml: hunkDelta, isDiff: true, unchanged: false };
    }
    return { yaml: fullCompacted, isDiff: false, unchanged: false };
  }

  // Fallback for huge trees / large edit distances: O(N) prefix/suffix + multiset diff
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

  let removedCount = 0;
  const removedSamples: string[] = [];
  for (const [line, count] of prevCounts.entries()) {
    if (count > 0) {
      removedCount += count;
      if (removedSamples.length < 4) removedSamples.push(line.trim());
    }
  }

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

  if (nextLines.length > 0 && changedCount / nextLines.length > 0.55) {
    const compacted = compactSnapshotYaml(nextYaml, fullMaxChars);
    return { yaml: compacted.yaml, isDiff: false, unchanged: false };
  }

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
  const fullCompacted = compactSnapshotYaml(nextYaml, fullMaxChars).yaml;
  if (diffText.length * 10 >= fullCompacted.length * 7) {
    return { yaml: fullCompacted, isDiff: false, unchanged: false };
  }
  const bounded = compactSnapshotYaml(diffText, maxDiffChars);
  return { yaml: bounded.yaml, isDiff: true, unchanged: false };
}
