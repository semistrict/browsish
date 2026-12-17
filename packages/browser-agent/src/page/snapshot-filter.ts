// Ported from Microsoft Playwright MCP (Apache-2.0) src/snapshot/*

export interface SnapshotFilterOptions {
  onlyInteractive?: boolean;
  includePatterns?: string[];
}

interface YamlNode {
  content: string;
  level: number;
  children: YamlNode[];
  metadata: {
    role?: string;
    name?: string;
    ref?: string;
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

function extractMetadata(line: string): YamlNode["metadata"] {
  const metadata: YamlNode["metadata"] = {};
  const roleMatch = /^[\s]*-\s*(\w+)/.exec(line);
  if (roleMatch?.[1]) metadata.role = roleMatch[1];

  const nameMatch = /"([^"]+)"/.exec(line);
  if (nameMatch?.[1]) metadata.name = nameMatch[1];

  const refMatch = /\[ref=([^\]]+)\]/.exec(line);
  if (refMatch?.[1]) metadata.ref = refMatch[1];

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

function renderYamlNodes(nodes: YamlNode[]): string {
  const lines: string[] = [];
  const walk = (node: YamlNode): void => {
    lines.push(node.content);
    for (const child of node.children) walk(child);
  };
  for (const root of nodes) walk(root);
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
    const filteredChildren = filterTree(node.children, options);
    if (matchesNode(node, options) || filteredChildren.length > 0) {
      result.push({ ...node, children: filteredChildren });
    }
  }
  return result;
}

export function filterPlaywrightSnapshot(
  yamlContent: string,
  options: SnapshotFilterOptions,
): string {
  const hasInteractive = Boolean(options.onlyInteractive);
  const hasPatterns = Boolean(options.includePatterns && options.includePatterns.length > 0);
  if (!hasInteractive && !hasPatterns) {
    return yamlContent;
  }
  const parsed = parseYamlLines(yamlContent);
  return renderYamlNodes(filterTree(parsed, options));
}
