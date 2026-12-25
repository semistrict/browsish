import { CommandManifestSchema, EXTENSION_STORE_URL } from "@loopin/protocol";
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAppHandler } from "../src/index";
import { createTestBouncerIdentity } from "./bouncer-identity";

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

async function get(path: string, method = "GET"): Promise<Response> {
  const bouncer = await createTestBouncerIdentity();
  const handler = createAppHandler({ fetchImpl: bouncer.mockFetch });
  return handler.fetch!(new Request(`${env.BOUNCER_ORIGIN}${path}`, { method }), env, ctx);
}

describe("landing page", () => {
  it.each(["/", "/support"])("%s offers the Chrome extension and Loopin Browser", async (path) => {
    const res = await get(path);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=60");

    const html = await res.text();
    expect(html).toContain(`href="${EXTENSION_STORE_URL}"`);
    expect(html).toContain('href="#browser"');
    expect(html).toContain('id="browser"');
    expect(html).toContain('<code id="browser-npx">npx @semistrict/loopin browser</code>');
    expect(html).not.toContain("for Mac");
  });

  it("puts the encrypted CLI and source build before the opt-in hosted backup", async () => {
    const html = await (await get("/")).text();
    expect(html).toContain("npx @semistrict/loopin login");
    expect(html).toContain("git clone https://github.com/semistrict/browsish");
    expect(html).toContain("pnpm --filter @semistrict/loopin build");
    expect(html).toContain("node apps/cli/dist/cli.js login");
    expect(html).toContain("loopin mcp");
    expect(html.indexOf("loopin mcp")).toBeLessThan(html.indexOf("Hosted MCP backup"));
    expect(html).toMatch(/turn off\s+<strong>Encrypted CLI only<\/strong>/);
    expect(html).toContain("routing metadata");
    expect(html).toContain("Open in Browsish");
    expect(html).toContain(`<code id="mcp-url">${env.BOUNCER_ORIGIN}/mcp</code>`);
    expect(html).toContain(`claude mcp add --transport http loopin ${env.BOUNCER_ORIGIN}/mcp`);
  });

  it("loads no third-party fonts, scripts or styles", async () => {
    const html = await (await get("/")).text();
    const external = [...html.matchAll(/<(?:link|script)\b[^>]*\b(?:href|src)="(https?:[^"]+)"/g)]
      .map((match) => match[1])
      .filter((url) => !url!.startsWith(env.BOUNCER_ORIGIN));
    expect(external).toEqual([]);
    expect(html).not.toMatch(/url\(\s*["']?https?:/);
  });

  it("answers HEAD with the same headers and no body", async () => {
    const res = await get("/", "HEAD");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(await res.text()).toBe("");
  });
});

describe("privacy page", () => {
  it("serves the policy", async () => {
    const res = await get("/privacy");
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=300");
    const html = await res.text();
    expect(html).toContain("<h1>Privacy Policy</h1>");
    expect(html).toContain("The loopin relay cannot read");
    expect(html).toContain("default in Chrome and Loopin Browser");
    expect(html).toContain("message’s ID, size, timing and type");
    expect(html).toContain("decrypts it to restore the session");
    expect(html).toContain("https://github.com/semistrict/browsish/tree/main/apps/backend");
    expect(html).toContain("Hosted MCP");
    expect(html).toContain("Open in Browsish");
    expect(html).toContain("Problem reports");
    expect(html).toContain("report_problem");
  });
});

describe("CLI manifest endpoint", () => {
  it("serves a valid declarative command manifest with ETag and 304 support", async () => {
    const bouncer = await createTestBouncerIdentity();
    const handler = createAppHandler({ fetchImpl: bouncer.mockFetch });

    const res = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/cli/manifest.json`),
      env,
      ctx,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("application/json");
    const etag = res.headers.get("ETag");
    expect(etag).toMatch(/^"[0-9a-f]{32}"$/);

    const parsed = CommandManifestSchema.safeParse(await res.json());
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.commands.some((c) => c.cli === "report" && c.id === "report_problem")).toBe(true);
      expect(parsed.data.commands.some((c) => c.cli === "snapshot" && c.id === "browser_snapshot")).toBe(true);
    }

    const notModified = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/cli/manifest.json`, {
        headers: { "If-None-Match": etag! },
      }),
      env,
      ctx,
    );
    expect(notModified.status).toBe(304);
  });
});

describe("local-mode tab and skill instruction docs", () => {
  it("renders same-machine local instructions for /tab/:id?local=1 and /skill.md?local=1", async () => {
    const tabRes = await get("/tab/k3v?local=1");
    expect(tabRes.status).toBe(200);
    const tabBody = await tabRes.text();
    expect(tabBody).toContain("same machine only");
    expect(tabBody).toContain("no Cloudflare proxy");
    expect(tabBody).toContain("loopin snapshot --tab k3v --local");
    expect(tabBody).toContain("#pair=lp2");
    expect(tabBody).not.toContain("Hosted MCP backup");

    const skillRes = await get("/skill.md?local=48000");
    expect(skillRes.status).toBe(200);
    const skillBody = await skillRes.text();
    expect(skillBody).toContain("same machine only");
    expect(skillBody).toContain("http://127.0.0.1:48000");
  });
});
