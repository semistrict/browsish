import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveSelfSpawnSpec } from "../src/self-spawn";

describe("resolveSelfSpawnSpec", () => {
  let dir: string;
  let script: string;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "loopin-self-spawn-")));
    script = join(dir, "cli.js");
    writeFileSync(script, "");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("starts the script again when it was run by file", () => {
    expect(resolveSelfSpawnSpec(["/bin/node", script, "local"], "/bin/node")).toEqual({
      command: "/bin/node",
      prefixArgs: [script],
    });
  });

  it("follows the link that npx and global installs run", () => {
    mkdirSync(join(dir, ".bin"));
    const link = join(dir, ".bin", "loopin");
    symlinkSync("../cli.js", link);
    expect(resolveSelfSpawnSpec(["/bin/node", link, "local"], "/bin/node").prefixArgs).toEqual([script]);
  });

  it.each([
    { name: "no script", argv: ["/app/loopin"] },
    { name: "the executable", argv: ["/app/loopin", process.execPath] },
    { name: "a subcommand", argv: ["/app/loopin", "local"] },
  ])("starts the executable alone when argv holds $name", ({ argv }) => {
    expect(resolveSelfSpawnSpec(argv, "/app/loopin")).toEqual({ command: "/app/loopin", prefixArgs: [] });
  });
});
