#!/usr/bin/env node
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

const INSTANCE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const SIG_BYTES = 16; // 128-bit truncated HMAC-SHA256 (22 base64url chars)

function usage() {
  console.error(`Usage: mint.mjs [instance-id] [options]

Offline capability URL generator for browsish Cloudflare Containers.
Signs a Durable Object instance ID locally using SHARED_SECRET — the secret is never sent over the network.

Options:
  --url <base-url>     Base URL (default: $BROWSISH_URL or https://browsish.semistrict.com)
  --secret <secret>    Shared secret (default: $BROWSISH_SHARED_SECRET or ./secrets.json)
  --write              Print only the read/write URL
  --read               Print only the read-only URL
  --json               Print JSON { instanceId, readWriteUrl, readUrl }
  --open               Open the read/write URL in the default browser
  -h, --help           Show this help
`);
}

function toBase64Url(buf) {
  return buf
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function signToken(secret, mode, instanceId) {
  const sig = createHmac("sha256", secret)
    .update(`browsish:v1:${mode}:${instanceId}`)
    .digest()
    .subarray(0, SIG_BYTES);
  return `${mode}.${instanceId}.${toBase64Url(sig)}`;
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
let baseUrl = process.env.BROWSISH_URL || "https://browsish.semistrict.com";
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
  } else if (arg === "--url") {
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
  } else if (!instanceId) {
    instanceId = arg;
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

const secret = loadSecret(explicitSecret);
const origin = baseUrl.replace(/\/+$/, "");
const rwToken = signToken(secret, "rw", instanceId);
const rToken = signToken(secret, "r", instanceId);
const readWriteUrl = `${origin}/i/${rwToken}/`;
const readUrl = `${origin}/i/${rToken}/`;

if (asJson) {
  console.log(
    JSON.stringify(
      { instanceId, readWriteId: rwToken, readId: rToken, readWriteUrl, readUrl },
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
  console.log(`read/write id: ${rwToken}`);
  console.log(`read-only id:  ${rToken}`);
  console.log(`read/write:    ${readWriteUrl}`);
  console.log(`read-only:     ${readUrl}`);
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
