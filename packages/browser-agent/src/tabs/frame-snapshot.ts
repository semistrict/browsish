/**
 * Pure multi-frame ARIA snapshot stitching and ref prefixing/parsing.
 *
 * Top-frame refs stay `e1`, `e2`, ...; each accessible subframe gets a positive integer
 * `frameSeq` and prefixes its refs as `f1e1`, `f2e1`, ... (matching Playwright MCP's convention).
 * Subframes are matched back to their parent `<iframe [ref=...]>` element using the standard
 * cross-origin `WindowProxy` index path (`parent[i] === window`), requiring neither `postMessage`
 * nor extra browser permissions.
 */
import type { TabGrant } from "@loopin/protocol";
import type { FrameSnapshotData } from "../page/runtime-api";
import { filterPlaywrightSnapshot, pruneSnapshotNoise, type SnapshotFilterOptions } from "../page/snapshot-filter";

export interface ParsedFrameRef {
  /** `0` for top-frame refs (`e12`); positive frame sequence for subframe refs (`f2e12` -> `2`). */
  frameSeq: number;
  ref: string;
}

const FRAME_REF_PATTERN = /^f([1-9]\d*)e\d+$/;

export function parseFrameRef(ref: string): ParsedFrameRef {
  const match = FRAME_REF_PATTERN.exec(ref);
  return { frameSeq: match ? Number(match[1]) : 0, ref };
}

/**
 * Rewrites `[ref=eN]` attribute tokens on ARIA YAML lines to `[ref=f<frameSeq>eN]` when
 * `frameSeq > 0` and `eN` is in `rawRefs`. Only rewrites outside quoted strings and before any
 * `: <text>` value suffix so literal page text is never altered.
 */
export function prefixYamlRefs(
  yaml: string,
  frameSeq: number,
  rawRefs: ReadonlySet<string>,
): string {
  if (frameSeq <= 0 || rawRefs.size === 0) return yaml;
  const prefix = `f${frameSeq}`;

  return yaml
    .split("\n")
    .map((line) => rewriteLineRef(line, prefix, rawRefs))
    .join("\n");
}

function rewriteLineRef(line: string, prefix: string, rawRefs: ReadonlySet<string>): string {
  // Walk to find the end of the YAML node header (first unquoted ':' followed by space or EOL).
  let inQuotes = false;
  let headerEnd = line.length;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "\\" && inQuotes) {
      i += 1;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && ch === ":" && (i + 1 === line.length || line[i + 1] === " ")) {
      headerEnd = i;
      break;
    }
  }

  const header = line.slice(0, headerEnd);
  const rest = line.slice(headerEnd);

  // Replace [ref=eN] outside quoted strings inside the header.
  let out = "";
  inQuotes = false;
  for (let i = 0; i < header.length; ) {
    const ch = header[i]!;
    if (ch === "\\" && inQuotes) {
      out += header.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      out += ch;
      i += 1;
      continue;
    }
    if (!inQuotes && header.startsWith("[ref=", i)) {
      const close = header.indexOf("]", i + 5);
      if (close > i + 5) {
        const raw = header.slice(i + 5, close);
        if (rawRefs.has(raw)) {
          out += `[ref=${prefix}${raw}]`;
          i = close + 1;
          continue;
        }
      }
    }
    out += ch;
    i += 1;
  }

  return out + rest;
}

export interface CapturedFrameSnapshot {
  frameId: number;
  frameSeq: number;
  data: FrameSnapshotData;
}

export interface FrameAncestorLink {
  parentFrameId: number;
  iframeRef: string;
}

export interface StitchedSnapshotResult {
  url: string;
  title: string;
  yaml: string;
  note?: string;
  /** Label of the active modal dialog when the top frame auto-scoped to a modal. */
  scopedModal?: string;
  /** Unique `http(s)` origins of cross-origin iframes that could not be scripted. */
  blockedOrigins: string[];
  /** For each stitched subframe `frameId`, the ancestor chain from immediate parent up to top frame. */
  ancestorsByFrameId: Map<number, FrameAncestorLink[]>;
}

const IFRAME_REF_LINE = /^(\s*)-\s*iframe\b[^\n]*?\[ref=([^\]]+)\]([^\n]*)$/;

function indentBlock(yaml: string, spaces: number): string[] {
  const pad = " ".repeat(spaces);
  return yaml
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => pad + line);
}

function formatHost(origin: string): string {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

export function buildBlockedIframesNote(
  blockedOrigins: readonly string[],
  grant: TabGrant | undefined,
): string | undefined {
  if (blockedOrigins.length === 0) return undefined;
  const hosts = blockedOrigins.map(formatHost);
  const originList = blockedOrigins.join(", ");
  const plural = blockedOrigins.length > 1;

  if (grant !== "permanent") {
    const reach =
      grant === "saved"
        ? "the user's saved access to this site does not cover other sites embedded in it"
        : "Chrome's activeTab permission only covers the top-level site";
    return (
      `Note: Cross-origin iframe content from ${originList} is not accessible because ` +
      `${reach}. If you need to read or interact with ` +
      `${plural ? "these embedded frames" : "this embedded frame"}, ask the user to click the ` +
      `loopin extension icon on this tab and allow embedded frame access for ${hosts.join(", ")}.`
    );
  }
  return (
    `Note: Cross-origin iframe content from ${originList} could not be read (the frame may still ` +
    `be loading or sandboxed).`
  );
}

/**
 * Stitches captured frame snapshots into a single ARIA YAML tree rooted at the top frame,
 * annotates inaccessible cross-origin iframes, and applies snapshot filters after stitching.
 */
export function stitchFrameSnapshots(
  frames: readonly CapturedFrameSnapshot[],
  options: SnapshotFilterOptions & { grant?: TabGrant } = {},
): StitchedSnapshotResult {
  const byPath = new Map<string, CapturedFrameSnapshot>();
  for (const frame of frames) {
    byPath.set(frame.data.framePath.join(","), frame);
  }

  const top = byPath.get("") ?? frames.find((f) => f.frameId === 0) ?? frames[0];
  if (!top) {
    return {
      url: "",
      title: "",
      yaml: "- document: (empty)",
      blockedOrigins: [],
      ancestorsByFrameId: new Map(),
    };
  }

  const blockedOriginSet = new Set<string>();
  const ancestorsByFrameId = new Map<number, FrameAncestorLink[]>();
  const visitedPaths = new Set<string>();

  const renderFrame = (
    frame: CapturedFrameSnapshot,
    ancestors: readonly FrameAncestorLink[],
  ): string[] => {
    const pathKey = frame.data.framePath.join(",");
    if (visitedPaths.has(pathKey)) return [];
    visitedPaths.add(pathKey);

    const iframeByRef = new Map(frame.data.iframes.map((info) => [info.ref, info]));
    const output: string[] = [];

    for (const line of frame.data.yaml.split("\n")) {
      if (line.trim() === "") continue;
      const match = IFRAME_REF_LINE.exec(line);
      if (!match) {
        output.push(line);
        continue;
      }

      const indent = match[1]?.length ?? 0;
      const ref = match[2]!;
      const info = iframeByRef.get(ref);
      if (!info) {
        output.push(line);
        continue;
      }

      const childPath = info.childIndex >= 0 ? [...frame.data.framePath, info.childIndex].join(",") : null;
      const child = childPath !== null ? byPath.get(childPath) : undefined;

      if (child && !visitedPaths.has(childPath!)) {
        const nextAncestors: FrameAncestorLink[] = [
          { parentFrameId: frame.frameId, iframeRef: ref },
          ...ancestors,
        ];
        ancestorsByFrameId.set(child.frameId, nextAncestors);
        const childLines = renderFrame(child, nextAncestors);
        if (childLines.length > 0) {
          const parentLine = line.trimEnd().endsWith(":") ? line : `${line}:`;
          output.push(parentLine);
          output.push(...indentBlock(childLines.join("\n"), indent + 2));
        } else {
          output.push(line);
        }
        continue;
      }

      // Iframe was not captured: annotate cross-origin iframes clearly so agents know why it's empty.
      if (!info.sameOrigin && info.origin) {
        blockedOriginSet.add(info.origin);
        const base = line.trimEnd().endsWith(":") ? line.trimEnd().slice(0, -1) : line.trimEnd();
        output.push(`${base} [cross-origin=${info.origin}, inaccessible]`);
      } else {
        output.push(line);
      }
    }

    return output;
  };

  const stitched = pruneSnapshotNoise(renderFrame(top, []).join("\n"));
  const filtered = filterPlaywrightSnapshot(stitched, {
    onlyInteractive: options.onlyInteractive,
    includePatterns: options.includePatterns,
    compact: options.compact,
    depth: options.depth,
  });
  const blockedOrigins = [...blockedOriginSet];
  const modalNote = top.data.scopedModal
    ? `Scoped to modal dialog ${JSON.stringify(top.data.scopedModal)} (pass --full to include the background page).`
    : undefined;
  const iframeNote = buildBlockedIframesNote(blockedOrigins, options.grant);
  const note = [modalNote, iframeNote].filter(Boolean).join("\n") || undefined;

  return {
    url: top.data.url,
    title: top.data.title,
    yaml: filtered || "- document: (empty)",
    ...(note ? { note } : {}),
    ...(top.data.scopedModal ? { scopedModal: top.data.scopedModal } : {}),
    blockedOrigins,
    ancestorsByFrameId,
  };
}
