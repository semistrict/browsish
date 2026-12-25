import { realpathSync } from "node:fs";

/**
 * How to start this CLI again as a separate process: `node dist/cli.js`, or the executable itself
 * when it is a Node SEA binary.
 *
 * `npx` and global installs start it through npm's `bin/loopin` link, so the link is followed to
 * the script it names. In a SEA binary `argv[1]` is absent, the executable, or a subcommand.
 */
export function resolveSelfSpawnSpec(
  argv: readonly string[] = process.argv,
  execPath: string = process.execPath,
): { command: string; prefixArgs: string[] } {
  const script = realPathOrNull(argv[1]);
  return { command: execPath, prefixArgs: script && /\.(?:[cm]?js|ts)$/i.test(script) ? [script] : [] };
}

function realPathOrNull(path: string | undefined): string | null {
  if (!path) return null;
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}
