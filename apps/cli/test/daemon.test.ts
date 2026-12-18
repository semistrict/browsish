import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  resolveDaemonSocketPath,
  shouldUseDaemon,
  startDaemonServer,
  stopDaemon,
  tryRunViaDaemon,
} from "../src/daemon";

describe("CLI local daemon", () => {
  it("routes normal browser commands to the daemon and skips interactive/meta commands", () => {
    expect(shouldUseDaemon(["snapshot"], {})).toBe(true);
    expect(shouldUseDaemon(["click", "e12", "--element", "Save"], {})).toBe(true);
    expect(shouldUseDaemon(["--session", "s1", "navigate", "https://example.com"], {})).toBe(true);
    expect(shouldUseDaemon(["mcp"], {})).toBe(false);
    expect(shouldUseDaemon(["login"], {})).toBe(false);
    expect(shouldUseDaemon(["pair", "lp2.abc"], {})).toBe(false);
    expect(shouldUseDaemon(["skill"], {})).toBe(false);
    expect(shouldUseDaemon(["--help"], {})).toBe(false);
    expect(shouldUseDaemon(["eval", "-"], {})).toBe(false);
    expect(shouldUseDaemon(["snapshot"], { LOOPIN_NO_DAEMON: "1" })).toBe(false);
  });

  it("executes commands over the Unix socket and stops cleanly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "loopin-daemon-test-"));
    const configPath = join(dir, "config.json");
    writeFileSync(configPath, JSON.stringify({ origin: "https://loopin.semistrict.com" }));
    const prevConfigDir = process.env.LOOPIN_CONFIG_DIR;
    process.env.LOOPIN_CONFIG_DIR = dir;

    const handle = await startDaemonServer({ configPath, idleTimeoutMs: 10_000 });
    try {
      expect(resolveDaemonSocketPath(configPath)).toBe(handle.socketPath);
      const res = await tryRunViaDaemon(["status"], "loopin");
      expect(res).not.toBeNull();
      expect(res!.exitCode).toBe(0);
      expect(res!.stdout).toContain("Origin: https://loopin.semistrict.com");

      const stopped = await stopDaemon(configPath);
      expect(stopped).toBe(true);
    } finally {
      await handle.close();
      if (prevConfigDir === undefined) delete process.env.LOOPIN_CONFIG_DIR;
      else process.env.LOOPIN_CONFIG_DIR = prevConfigDir;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
