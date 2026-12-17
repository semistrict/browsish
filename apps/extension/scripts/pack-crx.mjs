import { createHash, createPublicKey } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const require = createRequire(import.meta.url);
const crx3 = require("crx3");

const extRoot = resolve(import.meta.dirname, "..");
const distDir = join(extRoot, "dist");
const keysDir = join(extRoot, ".keys");
const keyPath = join(keysDir, "loopin.pem");

const manifest = JSON.parse(readFileSync(join(distDir, "manifest.json"), "utf8"));
const version = manifest.version || "0.1.0";
const crxPath = join(extRoot, `loopin-${version}.crx`);
const zipPath = join(extRoot, `loopin-${version}.zip`);

mkdirSync(keysDir, { recursive: true });

// Stage a clean copy of dist/ excluding source maps
const stagingDir = mkdtempSync(join(tmpdir(), "loopin-crx-"));
try {
  cpSync(distDir, stagingDir, {
    recursive: true,
    filter: (src) => !src.endsWith(".map"),
  });

  // The manifest's `key` pins an unpacked build to the published ID. The Web Store refuses a
  // package that carries it: the store signs with the item's key itself.
  const { key: _devOnlyKey, ...storeManifest } = manifest;
  const stagedManifestPath = join(stagingDir, "manifest.json");
  writeFileSync(stagedManifestPath, `${JSON.stringify(storeManifest, null, 2)}\n`);

  await crx3([stagedManifestPath], {
    keyPath,
    crxPath,
    zipPath,
  });

  // Compute deterministic Chrome Extension ID from the RSA public key
  const pem = readFileSync(keyPath, "utf8");
  const der = createPublicKey(pem).export({ type: "spki", format: "der" });
  const digest = createHash("sha256").update(der).digest();
  const alphabet = "abcdefghijklmnop";
  let extensionId = "";
  for (let i = 0; i < 16; i++) {
    const byte = digest[i];
    extensionId += alphabet[(byte >> 4) & 0xf] + alphabet[byte & 0xf];
  }

  console.log(
    JSON.stringify(
      {
        version,
        extensionId,
        crxPath,
        zipPath,
        keyPath,
      },
      null,
      2,
    ),
  );
} finally {
  rmSync(stagingDir, { recursive: true, force: true });
}
