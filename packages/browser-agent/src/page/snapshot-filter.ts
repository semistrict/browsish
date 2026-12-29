// Ported from Microsoft Playwright MCP (Apache-2.0) src/snapshot/* and extended with
// compact wrapper pruning and depth limiting.

export interface SnapshotFilterOptions {
  onlyInteractive?: boolean;
  includePatterns?: string[];
  compact?: boolean;
  depth?: number;
}

interface YamlNode {
  content: string;
  level: number;
  children: YamlNode[];
  metadata: {
    role?: string;
    name?: string;
    ref?: string;
    hasTextValue?: boolean;
    isInteractive?: boolean;
    hasPointerCursor?: boolean;
  };
}

const INTERACTIVE_ROLES = new Set([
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

/** Unnamed structural wrapper roles that add indentation noise without semantic value in compact mode. */
const COMPACT_DROP_WRAPPER_ROLES = new Set([
  "generic",
  "group",
  "none",
  "presentation",
  "rowgroup",
]);

/** Extra wrapper roles that become redundant when `--interactive` + `--compact` are combined. */
const INTERACTIVE_COMPACT_WRAPPER_ROLES = new Set([
  ...COMPACT_DROP_WRAPPER_ROLES,
  "cell",
  "gridcell",
  "paragraph",
  "list",
  "listitem",
]);

function extractMetadata(line: string): YamlNode["metadata"] {
  const metadata: YamlNode["metadata"] = {};
  const roleMatch = /^[\s]*-\s*([a-zA-Z][\w-]*)/.exec(line);
  if (roleMatch?.[1]) metadata.role = roleMatch[1];

  const nameMatch = /^[\s]*-\s*[a-zA-Z][\w-]*\s+"((?:\\.|[^"\\])*)"/.exec(line);
  if (nameMatch?.[1]) metadata.name = nameMatch[1];

  const refMatch = /\[ref=([^\]]+)\]/.exec(line);
  if (refMatch?.[1]) metadata.ref = refMatch[1];

  // Check whether the line carries inline text after `: ` (outside quoted strings)
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "\\" && inQuotes) {
      i += 1;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && ch === ":" && line[i + 1] === " ") {
      metadata.hasTextValue = line.slice(i + 2).trim().length > 0;
      break;
    }
  }

  metadata.hasPointerCursor = line.includes("[cursor=pointer]");
  metadata.isInteractive =
    (metadata.role ? INTERACTIVE_ROLES.has(metadata.role) : false) || metadata.hasPointerCursor;

  return metadata;
}

function parseYamlLines(yamlContent: string): YamlNode[] {
  const lines = yamlContent.split("\n");
  const roots: YamlNode[] = [];
  const stack: YamlNode[] = [];

  for (const line of lines) {
    if (line.trim() === "") continue;
    const indent = /^(\s*)/.exec(line)?.[1]?.length ?? 0;
    const node: YamlNode = {
      content: line,
      level: indent,
      children: [],
      metadata: extractMetadata(line),
    };

    while (stack.length > 0 && (stack[stack.length - 1]?.level ?? 0) >= indent) {
      stack.pop();
    }

    const parent = stack[stack.length - 1];
    if (parent) {
      parent.children.push(node);
    } else {
      roots.push(node);
    }
    stack.push(node);
  }

  return roots;
}

function reindentLine(line: string, depth: number): string {
  return `${" ".repeat(depth * 2)}${line.trimStart()}`;
}

function renderYamlNodes(nodes: YamlNode[], reindent = false): string {
  const lines: string[] = [];
  const walk = (node: YamlNode, depth: number): void => {
    lines.push(reindent ? reindentLine(node.content, depth) : node.content);
    for (const child of node.children) walk(child, depth + 1);
  };
  for (const root of nodes) walk(root, 0);
  return lines.join("\n");
}

function matchesNode(node: YamlNode, options: SnapshotFilterOptions): boolean {
  let matched = false;
  if (options.onlyInteractive) {
    matched = matched || Boolean(node.metadata.isInteractive);
  }
  if (options.includePatterns && options.includePatterns.length > 0) {
    const haystack = [node.metadata.role, node.metadata.name, node.content]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    matched =
      matched || options.includePatterns.some((pat) => haystack.includes(pat.toLowerCase()));
  }
  return matched;
}

function filterTree(nodes: YamlNode[], options: SnapshotFilterOptions): YamlNode[] {
  const result: YamlNode[] = [];
  for (const node of nodes) {
    const patternMatched =
      Boolean(options.includePatterns && options.includePatterns.length > 0) &&
      (() => {
        const haystack = [node.metadata.role, node.metadata.name, node.content]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        return options.includePatterns!.some((pat) => haystack.includes(pat.toLowerCase()));
      })();
    // When an includePattern matches a container (e.g. a table row matching "eu-west-payments-02"),
    // retain its subtree (filtered to interactive elements if onlyInteractive is also set) so the
    // container's action buttons aren't stripped out.
    if (patternMatched && !options.onlyInteractive) {
      result.push(node);
      continue;
    }
    const filteredChildren = filterTree(
      node.children,
      patternMatched && options.onlyInteractive ? { ...options, includePatterns: undefined } : options,
    );
    if (matchesNode(node, options) || filteredChildren.length > 0) {
      result.push({ ...node, children: filteredChildren });
    }
  }
  return result;
}

function isDroppableWrapper(node: YamlNode, onlyInteractive: boolean): boolean {
  const { role, name, ref, hasTextValue, isInteractive } = node.metadata;
  if (!role || isInteractive || hasTextValue) return false;
  if (onlyInteractive && INTERACTIVE_COMPACT_WRAPPER_ROLES.has(role)) {
    // In interactive+compact mode, drop pure container wrappers even if Playwright copied a ref onto generic/cell.
    return !name || role === "cell" || role === "gridcell";
  }
  if (name || ref) return false;
  return COMPACT_DROP_WRAPPER_ROLES.has(role);
}

function hasMeaningfulContent(node: YamlNode): boolean {
  const { name, ref, hasTextValue, isInteractive } = node.metadata;
  return Boolean(isInteractive || ref || name || hasTextValue || node.content.trimStart().startsWith("- text:"));
}

function compactTree(nodes: YamlNode[], onlyInteractive: boolean): YamlNode[] {
  const out: YamlNode[] = [];
  for (const node of nodes) {
    const children = compactTree(node.children, onlyInteractive);
    if (isDroppableWrapper(node, onlyInteractive)) {
      // Hoist meaningful children up one level instead of keeping an empty wrapper line.
      out.push(...children);
      continue;
    }
    // Drop empty structural leaves that carry no text, name, ref, or surviving children.
    if (children.length === 0 && !hasMeaningfulContent(node)) {
      continue;
    }
    out.push({ ...node, children });
  }
  return out;
}

function limitTreeDepth(nodes: YamlNode[], maxDepth: number, currentDepth = 0): YamlNode[] {
  if (currentDepth > maxDepth) return [];
  return nodes.map((node) => ({
    ...node,
    children: currentDepth === maxDepth ? [] : limitTreeDepth(node.children, maxDepth, currentDepth + 1),
  }));
}

function isRedundantPlainCell(node: YamlNode, parentRowName: string): boolean {
  const { role, name, hasTextValue, isInteractive } = node.metadata;
  if (isInteractive || node.children.length > 0) return false;
  if (role !== "cell" && role !== "gridcell" && role !== "columnheader" && role !== "rowheader") {
    return false;
  }
  if (hasTextValue) return false;
  if (!name) return true;
  return parentRowName.includes(name);
}

/**
 * Removes pure noise from raw Playwright ARIA YAML without dropping any interactive element,
 * landmark, or unique text:
 * - Drops plain leaf `cell`/`gridcell`/`columnheader`/`rowheader` children whose text is already
 *   repeated verbatim in their parent `row "..."` accessible name.
 * - Drops empty unnamed `generic`/`none`/`presentation` leaf nodes with no ref, text, or children.
 */
export function pruneSnapshotNoise(yamlContent: string): string {
  if (!yamlContent) return yamlContent;
  const parsed = parseYamlLines(yamlContent);
  let changed = false;

  const prune = (nodes: YamlNode[], parentRowName?: string): YamlNode[] => {
    const out: YamlNode[] = [];
    for (const node of nodes) {
      const nextRowName = node.metadata.role === "row" && node.metadata.name ? node.metadata.name : undefined;
      const children = prune(node.children, nextRowName);
      if (parentRowName && isRedundantPlainCell({ ...node, children }, parentRowName)) {
        changed = true;
        continue;
      }
      if (
        children.length === 0 &&
        !hasMeaningfulContent(node) &&
        (node.metadata.role === "generic" ||
          node.metadata.role === "none" ||
          node.metadata.role === "presentation")
      ) {
        changed = true;
        continue;
      }
      // Remove trailing `:` from a `row "..."` header if all its redundant child cells were pruned.
      let content = node.content;
      if (node.children.length > 0 && children.length === 0 && content.trimEnd().endsWith(":")) {
        content = content.trimEnd().slice(0, -1);
      }
      out.push({ ...node, content, children });
    }
    return out;
  };

  const pruned = prune(parsed);
  return changed ? renderYamlNodes(pruned, false) : yamlContent;
}

export function filterPlaywrightSnapshot(
  yamlContent: string,
  options: SnapshotFilterOptions,
): string {
  const hasInteractive = Boolean(options.onlyInteractive);
  const hasPatterns = Boolean(options.includePatterns && options.includePatterns.length > 0);
  const hasCompact = Boolean(options.compact);
  const hasDepth = typeof options.depth === "number" && options.depth >= 0;
  if (!hasInteractive && !hasPatterns && !hasCompact && !hasDepth) {
    return yamlContent;
  }

  let nodes = parseYamlLines(yamlContent);
  if (hasInteractive || hasPatterns) {
    nodes = filterTree(nodes, options);
  }
  if (hasCompact) {
    nodes = compactTree(nodes, hasInteractive);
  }
  if (hasDepth) {
    nodes = limitTreeDepth(nodes, options.depth!);
  }
  return renderYamlNodes(nodes, hasCompact);
}
