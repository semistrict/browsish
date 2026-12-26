import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  CWS_RELEASE_HISTORY,
  DEFAULT_MIN_EXTENSION_VERSION,
  EXTENSION_ID,
  isSemverAtLeast,
  parseSemver,
} from "@loopin/protocol";
import { AGENT_VERSION } from "@loopin/browser-agent";
import { describe, expect, it } from "vitest";
// @ts-expect-error ESM build script without d.ts
import { stampServiceWorker, transformBrowsishManifest } from "../scripts/build-browsish.mjs";

interface ChromeManifest {
  manifest_version: number;
  sandbox?: { pages: string[] };
  content_security_policy?: { sandbox?: string; extension_pages?: string };
  web_accessible_resources?: unknown[];
  version: string;
  key?: string;
  permissions?: string[];
  host_permissions?: string[];
  optional_host_permissions?: string[];
  externally_connectable?: { matches?: string[] };
  action?: { default_popup?: string };
  background?: { service_worker?: string; type?: string };
}

/** Chrome's ID for an extension: the first 16 bytes of its public key's SHA-256, in hex over a–p. */
function chromeExtensionId(publicKeyBase64: string): string {
  const digest = createHash("sha256").update(Buffer.from(publicKeyBase64, "base64")).digest();
  return Array.from(digest.subarray(0, 16), (byte) =>
    String.fromCharCode(97 + (byte >> 4), 97 + (byte & 0xf)),
  ).join("");
}

describe("Chrome MV3 manifest constraints", () => {
  const manifestPath = resolve(import.meta.dirname, "../public/manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as ChromeManifest;

  it("uses MV3 with activeTab and strictly zero install-time host permissions", () => {
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.permissions?.toSorted()).toEqual(["activeTab", "alarms", "cookies", "offscreen", "scripting", "storage"]);
    expect(manifest.host_permissions).toBeUndefined();
    expect(manifest.optional_host_permissions).toEqual(["*://*/*"]);
    expect(manifest.externally_connectable).toEqual({
      matches: ["https://browsish.semistrict.com/*"],
    });
    expect(manifest.background?.service_worker).toBe("background.js");
  });

  it("keeps dynamic code inside an opaque sandbox without network or public resources", () => {
    expect(manifest.sandbox?.pages).toEqual(["sandbox.html"]);
    expect(manifest.web_accessible_resources).toBeUndefined();
    expect(manifest.content_security_policy?.extension_pages ?? "").not.toContain("unsafe-eval");
    const directives = manifest.content_security_policy?.sandbox?.split(";").map((d) => d.trim());
    expect(directives).toEqual(expect.arrayContaining([
      "sandbox allow-scripts", "default-src 'none'", "connect-src 'none'", "worker-src blob:",
    ]));
  });

  // With no host permissions the extension reaches /auth only through CORS, which the backend
  // answers for listed origins. Without `key` an unpacked build's ID comes from its directory.
  it("pins every build to an ID the backend's /auth routes answer", () => {
    const wrangler = readFileSync(resolve(import.meta.dirname, "../../backend/wrangler.jsonc"), "utf8");
    const allowedOrigins = /"EXTENSION_ORIGINS":\s*"([^"]*)"/.exec(wrangler)?.[1]?.split(",");
    const computedId = chromeExtensionId(manifest.key ?? "");

    expect(computedId).toBe(EXTENSION_ID);
    expect(allowedOrigins?.map((origin) => origin.trim())).toContain(
      `chrome-extension://${computedId}`,
    );
  });

  it("keeps manifest version, package.json, agent version, CWS release history, and backend ratchet aligned", () => {
    const pkg = JSON.parse(
      readFileSync(resolve(import.meta.dirname, "../package.json"), "utf8"),
    ) as { version: string };
    const wrangler = readFileSync(resolve(import.meta.dirname, "../../backend/wrangler.jsonc"), "utf8");
    const wranglerMinVersion = /"MIN_EXTENSION_VERSION":\s*"([^"]*)"/.exec(wrangler)?.[1];

    expect(parseSemver(manifest.version)).not.toBeNull();
    expect(manifest.version).toBe(pkg.version);
    // The agent core reports AGENT_VERSION to the backend; the extension ships exactly that core.
    expect(manifest.version).toBe(AGENT_VERSION);
    expect(wranglerMinVersion).toBe(DEFAULT_MIN_EXTENSION_VERSION);
    expect(isSemverAtLeast(manifest.version, wranglerMinVersion!)).toBe(true);

    // Raising the version releases it (.github/workflows/ci.yml), so its record has to land with it.
    expect(CWS_RELEASE_HISTORY.at(-1)!.version).toBe(manifest.version);
  });

  it("derives the embedded Browsish manifest with every-tab access and no pages of its own without mutating the CWS manifest", () => {
    const browsish = transformBrowsishManifest(manifest) as ChromeManifest & { name: string };
    expect(browsish.name).toBe("loopin (Browsish)");
    expect(browsish.permissions?.toSorted()).toEqual(["alarms", "debugger", "offscreen", "scripting", "storage", "tabs"]);
    expect(browsish.host_permissions).toEqual(["*://*/*"]);
    expect(browsish.optional_host_permissions).toBeUndefined();
    expect(browsish.action?.default_popup).toBeUndefined();
    expect(browsish.externally_connectable).toBeUndefined();
    expect(browsish.key).toBe(manifest.key);
    expect(chromeExtensionId(browsish.key ?? "")).toBe(EXTENSION_ID);
    expect(browsish.sandbox?.pages).toEqual(["sandbox.html"]);
    // Public CWS manifest stays untouched
    expect(manifest.host_permissions).toBeUndefined();
    expect(manifest.optional_host_permissions).toEqual(["*://*/*"]);
  });

  // Chrome keeps an unpacked extension's registered worker until both of these change.
  it("gives the embedded worker a name and a version of its own for each content", () => {
    const stamp = (script: string) => stampServiceWorker(manifest, Buffer.from(script)) as ChromeManifest;
    const [one, again, other] = [stamp("one"), stamp("one"), stamp("two")];
    expect(again).toEqual(one);
    expect(other.version).not.toBe(one.version);
    expect(other.background?.service_worker).not.toBe(one.background?.service_worker);
    expect(one.background?.service_worker).toMatch(/^background-[0-9a-f]{12}\.js$/);
    // Chrome takes up to four numbers, each at most 65535.
    expect(one.version.startsWith(`${manifest.version}.`)).toBe(true);
    const parts = one.version.split(".").map(Number);
    expect(parts).toHaveLength(4);
    expect(parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 65_535)).toBe(true);
    expect(manifest.background?.service_worker).toBe("background.js");
  });
});
