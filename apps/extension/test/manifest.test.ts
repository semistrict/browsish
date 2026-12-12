import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  CWS_RELEASE_HISTORY,
  DEFAULT_MIN_EXTENSION_VERSION,
  EXTENSION_ID,
  compareSemver,
  isSemverAtLeast,
  parseSemver,
} from "@loopin/protocol";
import { AGENT_VERSION } from "@loopin/browser-agent";
import { describe, expect, it } from "vitest";

interface ChromeManifest {
  manifest_version: number;
  version: string;
  key?: string;
  permissions?: string[];
  host_permissions?: string[];
  optional_host_permissions?: string[];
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
    expect(manifest.permissions?.toSorted()).toEqual(["activeTab", "cookies", "scripting", "storage"]);
    expect(manifest.host_permissions).toBeUndefined();
    expect(manifest.optional_host_permissions).toEqual(["*://*/*"]);
    expect(manifest.background?.service_worker).toBe("background.js");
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

    const latestRecordedCws = CWS_RELEASE_HISTORY.at(-1)!;
    expect(compareSemver(manifest.version, latestRecordedCws.version)).toBeGreaterThanOrEqual(0);
  });
});
