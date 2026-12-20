import { deviceKeysFingerprint } from "@bouncer/client/device";
import { startAgent } from "@loopin/browser-agent";
import { BrowserIdentitySchema, buildBrowserDeviceKeys } from "@loopin/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDesktopPlatform } from "../src/desktop-platform";
import type { HostBridgeLike, HostMethod, HostMethods } from "../src/host-client";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("desktop automatic startup login", () => {
  it("automatically initiates device login via openExternalUrl at startup and never opens a login tab inside Loopin", async () => {
    const createdTabs: string[] = [];
    const openedExternal: string[] = [];
    const loginNotices: Array<{ userCode: string; url: string }> = [];
    const mem = new Map<string, unknown>();

    globalThis.fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://bouncer.test/oauth/device_authorization") {
        const identity = BrowserIdentitySchema.parse(mem.get("loopin_e2ee_identity"));
        const fp = await deviceKeysFingerprint(buildBrowserDeviceKeys(identity));
        return Response.json({
          device_code: "dev_code_123",
          user_code: "LOOP-1234",
          verification_uri: "https://bouncer.test/device",
          verification_uri_complete: "https://bouncer.test/device?user_code=LOOP-1234",
          expires_in: 600,
          interval: 60,
          device_fingerprint: fp,
        });
      }
      return Response.json({ error: "authorization_pending" }, { status: 400 });
    }) as typeof fetch;

    const bridge: HostBridgeLike = {
      async call<M extends HostMethod>(method: M, ...args: unknown[]): Promise<HostMethods[M]["result"]> {
        if (method === "tabs.create") {
          createdTabs.push((args[0] as { url: string }).url);
        }
        if (method === "tabs.sessionId") return "sess-auto" as HostMethods[M]["result"];
        if (method === "tabs.list") return [] as HostMethods[M]["result"];
        return null as HostMethods[M]["result"];
      },
      on: () => () => {},
      setRequestHandler: () => {},
    };

    const platform = createDesktopPlatform({
      bridge,
      storage: {
        async get(keys) {
          const out: Record<string, unknown> = {};
          for (const k of keys) if (mem.has(k)) out[k] = mem.get(k);
          return out;
        },
        async set(items) {
          for (const [k, v] of Object.entries(items)) mem.set(k, v);
        },
        async remove(keys) {
          for (const k of keys) mem.delete(k);
        },
      },
      loadPageRuntime: async () => "",
      openExternalUrl: (url) => {
        openedExternal.push(url);
      },
      autoLoginOnStart: true,
      onDeviceLoginStarted: (pending) => {
        loginNotices.push({ userCode: pending.userCode, url: pending.verificationUriComplete });
      },
    });

    const agent = startAgent(platform, {
      backendUrl: "https://loopin.test",
      bouncerIssuer: "https://bouncer.test",
    });

    try {
      await agent.ready;
      expect(openedExternal).toEqual(["https://bouncer.test/device?user_code=LOOP-1234"]);
      expect(createdTabs).toEqual([]);
      expect(loginNotices).toEqual([
        { userCode: "LOOP-1234", url: "https://bouncer.test/device?user_code=LOOP-1234" },
      ]);
    } finally {
      agent.stop();
    }
  });
});
