#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extDir = path.resolve(__dirname, "..");

function loadDotEnv(filePath) {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env) || !process.env[key]) {
      process.env[key] = value;
    }
  }
}

/** The main checkout's copy of this package, whose gitignored files a worktree does not have. */
function mainCheckoutExtDir() {
  try {
    const git = (...args) => execFileSync("git", ["rev-parse", "--path-format=absolute", ...args], {
      cwd: extDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return path.join(path.dirname(git("--git-common-dir")), path.relative(git("--show-toplevel"), extDir));
  } catch {
    return extDir;
  }
}

// The first file to set a variable wins, and the environment wins over both.
loadDotEnv(path.join(extDir, ".env.cws"));
loadDotEnv(path.join(mainCheckoutExtDir(), ".env.cws"));

const CWS_SCOPE = "https://www.googleapis.com/auth/chromewebstore";
const CWS_API_BASE = "https://chromewebstore.googleapis.com/v2";
const CWS_UPLOAD_BASE = "https://chromewebstore.googleapis.com/upload/v2";

function requireEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable ${name} (set in env or apps/extension/.env.cws)`);
  }
  return value;
}

async function getAccessToken() {
  if (process.env.CWS_ACCESS_TOKEN?.trim()) {
    return process.env.CWS_ACCESS_TOKEN.trim();
  }

  const serviceAccount = requireEnv("CWS_SERVICE_ACCOUNT");
  const gcloudToken = execFileSync("gcloud", ["auth", "print-access-token"], {
    encoding: "utf8",
  }).trim();

  const headers = {
    Authorization: `Bearer ${gcloudToken}`,
    "Content-Type": "application/json",
  };
  if (process.env.CWS_GCP_PROJECT?.trim()) {
    headers["x-goog-user-project"] = process.env.CWS_GCP_PROJECT.trim();
  }

  const url = `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(serviceAccount)}:generateAccessToken`;
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      scope: [CWS_SCOPE],
      lifetime: "300s",
    }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Failed to mint CWS access token (HTTP ${res.status}): ${text}`);
  }
  const data = JSON.parse(text);
  if (!data.accessToken) {
    throw new Error(`IAM generateAccessToken response missing accessToken: ${text}`);
  }
  return data.accessToken;
}

async function cwsRequest(token, url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(options.headers ?? {}),
    },
  });
  const text = await res.text();
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { raw: text };
  }
  if (!res.ok) {
    throw new Error(`CWS API ${options.method ?? "GET"} ${url} failed (HTTP ${res.status}): ${JSON.stringify(parsed, null, 2)}`);
  }
  return parsed;
}

const { version } = JSON.parse(fs.readFileSync(path.join(extDir, "package.json"), "utf8"));

function defaultZipPath() {
  return path.join(extDir, `loopin-${version}.zip`);
}

function hasVersion(revisionStatus) {
  return revisionStatus?.distributionChannels?.some((channel) => channel.crxVersion === version) ?? false;
}

async function fetchStatus(token, itemName) {
  return cwsRequest(token, `${CWS_API_BASE}/${itemName}:fetchStatus`);
}

async function uploadZip(token, itemName, zipPath) {
  const resolved = path.resolve(zipPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`ZIP not found at ${resolved}. Run \`pnpm --filter @loopin/extension run pack:crx\` first.`);
  }
  const bytes = fs.readFileSync(resolved);
  console.log(`Uploading ${resolved} (${bytes.length} bytes) to ${itemName}...`);
  const result = await cwsRequest(token, `${CWS_UPLOAD_BASE}/${itemName}:upload`, {
    method: "POST",
    headers: {
      "Content-Type": "application/zip",
    },
    body: bytes,
  });
  console.log(JSON.stringify(result, null, 2));

  if (result.uploadState === "UPLOAD_IN_PROGRESS") {
    for (let attempt = 1; attempt <= 20; attempt++) {
      await new Promise((r) => setTimeout(r, 3000));
      const status = await fetchStatus(token, itemName);
      const state = status.lastAsyncUploadState;
      console.log(`Poll #${attempt}: lastAsyncUploadState=${state ?? "unknown"}`);
      if (state && state !== "UPLOAD_IN_PROGRESS") {
        console.log(JSON.stringify(status, null, 2));
        if (state !== "SUCCEEDED") {
          throw new Error(`Async upload finished with state ${state}`);
        }
        break;
      }
    }
  } else if (result.uploadState && result.uploadState !== "SUCCEEDED") {
    throw new Error(`Upload finished with state ${result.uploadState}`);
  }
  return result;
}

async function publishItem(token, itemName) {
  console.log(`Publishing ${itemName}...`);
  const result = await cwsRequest(token, `${CWS_API_BASE}/${itemName}:publish`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  console.log(JSON.stringify(result, null, 2));
  return result;
}

async function cancelSubmission(token, itemName) {
  console.log(`Cancelling pending submission for ${itemName}...`);
  const result = await cwsRequest(token, `${CWS_API_BASE}/${itemName}:cancelSubmission`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  console.log(JSON.stringify(result, null, 2));
  return result;
}

async function main() {
  const [command = "status", maybeZip] = process.argv.slice(2);
  if (command === "--help" || command === "-h") {
    console.log("Usage: node scripts/cws.mjs <status|upload|publish|cancel|release> [zipPath]");
    return;
  }

  const publisherId = requireEnv("CWS_PUBLISHER_ID");
  const itemId = requireEnv("CWS_ITEM_ID");
  const itemName = `publishers/${publisherId}/items/${itemId}`;
  const token = await getAccessToken();

  switch (command) {
    case "status": {
      const status = await fetchStatus(token, itemName);
      console.log(JSON.stringify(status, null, 2));
      break;
    }
    case "upload": {
      await uploadZip(token, itemName, maybeZip ?? defaultZipPath());
      break;
    }
    case "publish": {
      await publishItem(token, itemName);
      break;
    }
    case "cancel": {
      await cancelSubmission(token, itemName);
      break;
    }
    case "release": {
      const status = await fetchStatus(token, itemName);
      if (hasVersion(status.publishedItemRevisionStatus)) {
        throw new Error(`${version} is already on the Chrome Web Store. Raise the version to release again.`);
      }
      if (status.submittedItemRevisionStatus?.state === "PENDING_REVIEW") {
        if (hasVersion(status.submittedItemRevisionStatus)) {
          console.log(`${version} is already waiting for review.`);
          break;
        }
        console.log("Existing submission is PENDING_REVIEW — cancelling before re-uploading...");
        await cancelSubmission(token, itemName);
      }
      await uploadZip(token, itemName, maybeZip ?? defaultZipPath());
      await publishItem(token, itemName);
      break;
    }
    default:
      throw new Error(`Unknown command "${command}". Use status, upload, publish, cancel, or release.`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
