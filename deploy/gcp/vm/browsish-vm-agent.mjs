#!/usr/bin/env node
// Browsish GCE Browser VM Control Agent (`browsish-vm-agent`).
//
// Runs on each GCE browser VM (listens on internal VPC port 4751, authenticated via Bearer token)
// and bridges the stateless Cloud Run control plane to the single `browsish-chrome` Docker
// container running on this VM. Replaces Cloudflare Containers' `container.start` / `exec` /
// `destroy` primitives while keeping full Linux kernel support (cladefs FUSE + loop XFS,
// kernel WireGuard, Tailscale kernel routing, and `browsish-exitd` TUN).

import http from "node:http";
import crypto from "node:crypto";
import { execFile } from "node:child_process";

const CONTAINER_NAME = process.env.BROWSISH_CONTAINER_NAME || "browsish-browser";
const DEFAULT_IMAGE = process.env.BROWSISH_CHROME_IMAGE || "";
const AGENT_PORT = Number(process.env.VM_AGENT_PORT || "4751");
const AGENT_HOST = process.env.VM_AGENT_HOST || "0.0.0.0";
const AGENT_TOKEN = (process.env.VM_AGENT_TOKEN || "").trim();
const BROWSISH_PORT = Number(process.env.BROWSISH_PORT || "4747");
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const DEFAULT_EXEC_TIMEOUT_MS = 120_000;

export function constantTimeTokenEqual(presented, expected) {
  if (!expected || !presented) return false;
  const a = crypto.createHash("sha256").update(presented).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

function runCommand(cmd, args, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      {
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        env: options.env ?? process.env,
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ exitCode: 0, stdout: stdout ?? "", stderr: stderr ?? "" });
          return;
        }
        const code =
          typeof err.code === "number"
            ? err.code
            : err.killed
              ? 124
              : 1;
        resolve({
          exitCode: code,
          stdout: stdout ?? "",
          stderr: stderr || err.message || "command failed",
        });
      },
    );
  });
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw Object.assign(new Error("Request body too large"), { status: 413 });
    }
    chunks.push(chunk);
  }
  if (total === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Object.assign(new Error("Invalid JSON body"), { status: 400 });
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

export function createVmAgentHandler(options = {}) {
  const token = (options.token ?? AGENT_TOKEN).trim();
  const defaultImage = options.defaultImage ?? DEFAULT_IMAGE;
  const containerName = options.containerName ?? CONTAINER_NAME;
  const browsishPort = options.browsishPort ?? BROWSISH_PORT;
  const execFn = options.runCommand ?? runCommand;
  const fetchFn = options.fetch ?? fetch;
  const startedAt = Date.now();

  let state = "idle"; // idle | assigning | assigned | stopping
  let assignedInstanceId = null;
  let assignedImageRef = defaultImage || null;
  let assignedAt = null;
  let opChain = Promise.resolve();

  function serialized(fn) {
    const next = opChain.then(fn, fn);
    opChain = next.catch(() => {});
    return next;
  }

  async function isContainerRunning() {
    const r = await execFn("docker", ["inspect", "-f", "{{.State.Running}}", containerName], {
      timeoutMs: 10_000,
    });
    return r.exitCode === 0 && r.stdout.trim() === "true";
  }

  async function removeExistingContainer() {
    await execFn("docker", ["rm", "-f", containerName], { timeoutMs: 20_000 });
  }

  async function waitForLocalHealthz(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const running = await isContainerRunning();
      if (!running) {
        return { ok: false, reason: "container_exited" };
      }
      try {
        const res = await fetchFn(`http://127.0.0.1:${browsishPort}/healthz`, {
          signal: AbortSignal.timeout(Math.min(1500, Math.max(250, deadline - Date.now()))),
        });
        if (res.ok) {
          await res.body?.cancel();
          return { ok: true };
        }
        await res.body?.cancel();
      } catch {
        // Still booting.
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    return { ok: false, reason: "healthz_timeout" };
  }

  async function dockerExec(cmd, env = {}, timeoutMs = DEFAULT_EXEC_TIMEOUT_MS) {
    if (!Array.isArray(cmd) || cmd.length === 0 || !cmd.every((c) => typeof c === "string")) {
      throw Object.assign(new Error("cmd must be a non-empty string array"), { status: 400 });
    }
    const args = ["exec"];
    for (const [k, v] of Object.entries(env || {})) {
      if (typeof k === "string" && typeof v === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
        args.push("-e", `${k}=${v}`);
      }
    }
    args.push(containerName, ...cmd);
    return execFn("docker", args, { timeoutMs });
  }

  function parseUsedBytes(stdout) {
    const last = (stdout || "").trim().split("\n").pop()?.trim() ?? "";
    if (!/^\d+$/.test(last)) return null;
    const n = Number(last);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }

  return async function handleRequest(req, res) {
    const url = new URL(req.url || "/", "http://127.0.0.1");

    // Authenticate all endpoints when a token is configured.
    if (token) {
      const auth = req.headers.authorization || "";
      const presented = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
      if (!constantTimeTokenEqual(presented, token)) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
    }

    try {
      if (req.method === "GET" && url.pathname === "/agent/health") {
        const containerRunning = state === "assigned" ? await isContainerRunning() : false;
        sendJson(res, 200, {
          ok: true,
          state,
          instanceId: assignedInstanceId,
          imageRef: assignedImageRef,
          assignedAt,
          containerRunning,
          uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/agent/assign") {
        const body = await readJsonBody(req);
        const instanceId = typeof body.instanceId === "string" ? body.instanceId.trim() : "";
        if (!instanceId) {
          sendJson(res, 400, { error: "instanceId is required" });
          return;
        }
        const imageRef =
          (typeof body.imageRef === "string" && body.imageRef.trim()) || defaultImage;
        if (!imageRef) {
          sendJson(res, 400, { error: "imageRef is required (no default image configured)" });
          return;
        }
        const env = body.env && typeof body.env === "object" ? body.env : {};
        const waitForHealthzMs =
          typeof body.waitForHealthzMs === "number" && body.waitForHealthzMs > 0
            ? Math.min(body.waitForHealthzMs, 180_000)
            : 0;

        const result = await serialized(async () => {
          if (state === "assigned" && assignedInstanceId === instanceId) {
            if (await isContainerRunning()) {
              return { status: 200, payload: { ok: true, alreadyAssigned: true, instanceId, imageRef: assignedImageRef } };
            }
          } else if (state === "assigned" && assignedInstanceId !== instanceId) {
            return {
              status: 409,
              payload: { error: `VM is already assigned to ${assignedInstanceId}` },
            };
          }

          state = "assigning";
          await removeExistingContainer();

          // Pull image only if not already cached locally (pre-baked GCE images skip pull completely).
          const inspectImg = await execFn("docker", ["image", "inspect", imageRef], { timeoutMs: 10_000 });
          if (inspectImg.exitCode !== 0) {
            const pull = await execFn("docker", ["pull", imageRef], { timeoutMs: 300_000 });
            if (pull.exitCode !== 0) {
              state = "idle";
              return {
                status: 500,
                payload: { error: `Failed to pull image ${imageRef}: ${pull.stderr.slice(-500)}` },
              };
            }
          }

          const runArgs = [
            "run",
            "-d",
            "--name",
            containerName,
            "--network=host",
            // Chrome (uid 1000) is blocked by host iptables from reaching GCE metadata (169.254.169.254),
            // which is also the GCE VM's default DNS resolver. Give the container public resolvers and
            // clear GCE internal search domains so Chrome resolves internet hosts cleanly without touching
            // 169.254.169.254.
            "--dns=8.8.8.8",
            "--dns=1.1.1.1",
            "--dns-search=.",
            "--privileged",
            "--shm-size=1g",
            "--restart=no",
            "-e",
            `BROWSISH_PORT=${browsishPort}`,
          ];

          for (const [k, v] of Object.entries(env)) {
            if (typeof k === "string" && typeof v === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
              runArgs.push("-e", `${k}=${v}`);
            }
          }
          runArgs.push(imageRef);

          const start = await execFn("docker", runArgs, { timeoutMs: 60_000 });
          if (start.exitCode !== 0) {
            state = "idle";
            return {
              status: 500,
              payload: { error: `Failed to start container: ${start.stderr.slice(-500)}` },
            };
          }

          assignedInstanceId = instanceId;
          assignedImageRef = imageRef;
          assignedAt = Date.now();
          state = "assigned";

          if (waitForHealthzMs > 0) {
            const ready = await waitForLocalHealthz(waitForHealthzMs);
            if (!ready.ok) {
              return {
                status: 504,
                payload: { error: `Container did not become healthy: ${ready.reason}`, instanceId, imageRef },
              };
            }
          }

          return {
            status: 200,
            payload: {
              ok: true,
              instanceId,
              imageRef,
              containerId: start.stdout.trim(),
            },
          };
        });

        sendJson(res, result.status, result.payload);
        return;
      }

      if (req.method === "POST" && url.pathname === "/agent/exec") {
        const body = await readJsonBody(req);
        if (state !== "assigned" && state !== "stopping") {
          sendJson(res, 409, { error: `Cannot exec while VM state is ${state}` });
          return;
        }
        const timeoutMs =
          typeof body.timeoutMs === "number" && body.timeoutMs > 0
            ? Math.min(body.timeoutMs, 300_000)
            : DEFAULT_EXEC_TIMEOUT_MS;
        const out = await dockerExec(body.cmd, body.env, timeoutMs);
        sendJson(res, 200, out);
        return;
      }

      if (req.method === "POST" && url.pathname === "/agent/stop") {
        const body = await readJsonBody(req);
        const quiesce = body.quiesce !== false;
        const detachVolume = body.detachVolume !== false;

        const result = await serialized(async () => {
          state = "stopping";
          let usedBytes = null;
          let detachError = null;
          const running = await isContainerRunning();
          if (running) {
            if (quiesce) {
              await dockerExec(["/usr/local/bin/browsish-ctl", "quiesce"], {}, 30_000).catch(() => {});
            }
            if (detachVolume) {
              const det = await dockerExec(["/usr/local/bin/browsish-volume", "detach"], {}, 120_000);
              if (det.exitCode === 0) {
                usedBytes = parseUsedBytes(det.stdout);
              } else {
                detachError = det.stderr.trim().slice(-500);
              }
            }
            await execFn("docker", ["stop", "-t", "15", containerName], { timeoutMs: 30_000 });
          }
          await removeExistingContainer();
          assignedInstanceId = null;
          assignedAt = null;
          state = "idle";
          return {
            status: detachError ? 500 : 200,
            payload: {
              ok: !detachError,
              usedBytes,
              ...(detachError ? { error: detachError } : {}),
            },
          };
        });

        sendJson(res, result.status, result.payload);
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      const status = typeof err?.status === "number" ? err.status : 500;
      sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
    }
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (!AGENT_TOKEN) {
    console.error("browsish-vm-agent: VM_AGENT_TOKEN is required");
    process.exit(1);
  }
  const handler = createVmAgentHandler();
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  server.listen(AGENT_PORT, AGENT_HOST, () => {
    console.log(`browsish-vm-agent listening on http://${AGENT_HOST}:${AGENT_PORT}`);
  });
}
