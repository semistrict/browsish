#!/usr/bin/env node
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

const INSTANCE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
// Matches LINK_TTL_SEC in src/capability_link.ts: a link opens on a new device for 10 minutes and
// keeps working on the devices that opened it in time.
const LINK_TTL_SEC = 10 * 60;
const JWT_HEADER_B64 = toBase64Url(
  Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })),
);

function usage() {
  console.error(`Usage: pnpm run mint [start-url | instance-id] [start-url] [options]

Offline HS256 JWT capability URL generator for browsish Cloudflare Containers.
Signs a Durable Object instance ID (and optional start URL) locally using SHARED_SECRET —
the secret is never sent over the network. Each link opens on a new device for 10 minutes
after minting, then keeps working on the devices that opened it in time.

Examples:
  pnpm run mint
  pnpm run mint https://news.ycombinator.com
  pnpm run mint demo https://news.ycombinator.com
  pnpm run mint --start-url https://deadline.com --open

Options:
  -s, --start-url <url>  Initial URL to open when the instance boots
  --origin <base-url>    Browsish deployment origin (required unless $BROWSISH_URL is set)
  --secret <secret>      Shared secret (default: $BROWSISH_SHARED_SECRET or ./secrets.json)
  --write                Print only the read/write URL
  --read                 Print only the read-only URL
  --json                 Print JSON { instanceId, startUrl, readWriteId, readId, readWriteUrl, readUrl }
  --open                 Open the read/write URL in the default browser
  -h, --help             Show this help
`);
}

function toBase64Url(buf) {
  return buf
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function isUrlLike(value) {
  return /^https?:\/\//i.test(value);
}

function normalizeStartUrl(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    console.error(`error: invalid start URL "${raw}" (must be http:// or https://)`);
    process.exit(2);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    console.error(`error: invalid start URL protocol "${parsed.protocol}" (must be http: or https:)`);
    process.exit(2);
  }
  const normalized = parsed.toString();
  if (normalized.length > 2048) {
    console.error("error: start URL exceeds 2048 character limit");
    process.exit(2);
  }
  return normalized;
}

function signJwt(secret, mode, instanceId, startUrl, exp) {
  const payload = { m: mode, i: instanceId, exp };
  if (startUrl) payload.u = startUrl;
  const payloadB64 = toBase64Url(Buffer.from(JSON.stringify(payload)));
  const signingInput = `${JWT_HEADER_B64}.${payloadB64}`;
  const sig = createHmac("sha256", secret).update(signingInput).digest();
  return `${signingInput}.${toBase64Url(sig)}`;
}

function loadSecret(explicitSecret) {
  if (explicitSecret) return explicitSecret;
  if (process.env.BROWSISH_SHARED_SECRET) return process.env.BROWSISH_SHARED_SECRET;
  const here = dirname(fileURLToPath(import.meta.url));
  const secretsPath = join(here, "secrets.json");
  if (existsSync(secretsPath)) {
    const parsed = JSON.parse(readFileSync(secretsPath, "utf8"));
    if (typeof parsed.SHARED_SECRET === "string" && parsed.SHARED_SECRET.length > 0) {
      return parsed.SHARED_SECRET;
    }
  }
  console.error(
    "error: SHARED_SECRET not found. Pass --secret, set BROWSISH_SHARED_SECRET, or create deploy/cloudflare/secrets.json",
  );
  process.exit(1);
}

const args = process.argv.slice(2);
let instanceId = "";
let startUrl = "";
let baseUrl = process.env.BROWSISH_URL || "";
let explicitSecret = "";
let onlyWrite = false;
let onlyRead = false;
let asJson = false;
let openBrowser = false;

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "-h" || arg === "--help") {
    usage();
    process.exit(0);
  } else if (arg === "-s" || arg === "--start-url" || arg === "--url") {
    startUrl = args[++i] || "";
  } else if (arg === "--origin" || arg === "--base-url") {
    baseUrl = args[++i] || "";
  } else if (arg === "--secret") {
    explicitSecret = args[++i] || "";
  } else if (arg === "--write") {
    onlyWrite = true;
  } else if (arg === "--read") {
    onlyRead = true;
  } else if (arg === "--json") {
    asJson = true;
  } else if (arg === "--open") {
    openBrowser = true;
  } else if (arg.startsWith("-")) {
    console.error(`error: unknown flag ${arg}`);
    usage();
    process.exit(2);
  } else if (isUrlLike(arg) && !startUrl) {
    startUrl = arg;
  } else if (!instanceId) {
    instanceId = arg;
  } else if (!startUrl) {
    startUrl = arg;
  } else {
    console.error(`error: unexpected argument ${arg}`);
    usage();
    process.exit(2);
  }
}

if (!instanceId) {
  instanceId = `br-${toBase64Url(randomBytes(6)).toLowerCase()}`;
}

if (!INSTANCE_ID_RE.test(instanceId)) {
  console.error(
    `error: invalid instance ID "${instanceId}" (must match [A-Za-z0-9][A-Za-z0-9._-]{0,63})`,
  );
  process.exit(2);
}

const normalizedStartUrl = startUrl ? normalizeStartUrl(startUrl) : null;
const secret = loadSecret(explicitSecret);
const origin = baseUrl.trim().replace(/\/+$/, "");
if (!origin || !/^https?:\/\//i.test(origin)) {
  console.error(
    "error: deployment origin required. Pass --origin https://browsish.example.com or set BROWSISH_URL",
  );
  process.exit(2);
}
const exp = Math.floor(Date.now() / 1000) + LINK_TTL_SEC;
const rwToken = signJwt(secret, "rw", instanceId, normalizedStartUrl, exp);
const rToken = signJwt(secret, "r", instanceId, normalizedStartUrl, exp);
const readWriteUrl = `${origin}/i/${rwToken}/`;
const readUrl = `${origin}/i/${rToken}/`;

if (asJson) {
  console.log(
    JSON.stringify(
      {
        instanceId,
        startUrl: normalizedStartUrl,
        readWriteId: rwToken,
        readId: rToken,
        readWriteUrl,
        readUrl,
      },
      null,
      2,
    ),
  );
} else if (onlyWrite) {
  console.log(readWriteUrl);
} else if (onlyRead) {
  console.log(readUrl);
} else {
  console.log(`instance:      ${instanceId}`);
  if (normalizedStartUrl) {
    console.log(`start url:     ${normalizedStartUrl}`);
  }
  console.log(`read/write id: ${rwToken}`);
  console.log(`read-only id:  ${rToken}`);
  console.log(`read/write:    ${readWriteUrl}`);
  console.log(`read-only:     ${readUrl}`);
  console.log(`expires:       ${new Date(exp * 1000).toISOString()} (unless opened by then)`);
}

if (openBrowser) {
  const opener =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
        ? "cmd"
        : "xdg-open";
  const openerArgs =
    process.platform === "win32" ? ["/c", "start", "", readWriteUrl] : [readWriteUrl];
  spawn(opener, openerArgs, { detached: true, stdio: "ignore" }).unref();
}
