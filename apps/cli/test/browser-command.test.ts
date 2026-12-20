import { describe, expect, it, vi } from "vitest";
import { runBrowserCommand } from "../src/browser-command";
import { runCli } from "../src/cli";
import { createMemoryConfigStore } from "../src/config";

describe("loopin browser command", () => {
  it("prints browser help without requiring login", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(["browser", "--help"], {
      store: createMemoryConfigStore(),
      io: { stdout: (s) => out.push(s), stderr: (s) => err.push(s) },
    });
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("loopin browser [url...] [options]");
    expect(out.join("\n")).toContain("--profile <name>");
    expect(err).toEqual([]);
  });

  it("parses profile, no-restore, and positional URLs and awaits browser close", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const launchImpl = vi.fn(async () => ({
      host: {} as never,
      profileDir: "/tmp/loopin-profile-work",
      closed: Promise.resolve(0),
      close: async () => {},
    }));

    const code = await runBrowserCommand({
      argv: ["--profile", "work", "--no-restore", "https://example.com/"],
      cmd: "loopin",
      origin: "https://relay.example",
      io: { stdout: (s) => out.push(s), stderr: (s) => err.push(s) },
      launchImpl,
    });

    expect(code).toBe(0);
    expect(launchImpl).toHaveBeenCalledWith(
      expect.objectContaining({
        profile: "work",
        noRestore: true,
        urls: ["https://example.com/"],
        backendUrl: "https://relay.example",
      }),
    );
    expect(err.join("\n")).toContain("/tmp/loopin-profile-work");
  });
});
