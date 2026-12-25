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

  it.each([
    { name: "the relay `loopin local enable` chose", origin: undefined, expected: "http://127.0.0.1:50123" },
    { name: "a loopback --origin", origin: "http://127.0.0.1:50999", expected: "http://127.0.0.1:50999" },
    { name: "the chosen relay despite a remote --origin", origin: "https://relay.example", expected: "http://127.0.0.1:50123" },
  ])("starts local mode on $name", async ({ origin, expected }) => {
    const launchImpl = vi.fn(async () => ({
      host: {} as never,
      profileDir: "/tmp/loopin-profile",
      closed: Promise.resolve(0),
      close: async () => {},
    }));

    await runBrowserCommand({
      argv: ["--local"],
      cmd: "loopin",
      origin,
      store: createMemoryConfigStore({ localRelayUrl: "http://127.0.0.1:50123" }),
      io: { stdout: () => {}, stderr: () => {} },
      launchImpl,
    });

    expect(launchImpl).toHaveBeenCalledWith(expect.objectContaining({ localMode: true, localRelayUrl: expected }));
  });
});
