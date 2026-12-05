// CDP screencast -> ffmpeg video recorder for the active Browsish page.

import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";

import { config, ensureBrowsishTabOpen, sleep, waitForCdpReady } from "./bridge.mjs";

const CDP_ENDPOINT = config.cdpEndpoint;
const RECORDINGS_DIR = path.join(config.outputDir, "recordings");
const FFMPEG_BIN = process.env.BROWSISH_FFMPEG_BIN || "/usr/local/bin/ffmpeg";
const RECORDING_ID_RE = /^[a-zA-Z0-9._-]{4,80}$/;

let activeRecording = null;
export const completedRecordings = new Map();


async function pickActivePageTarget() {
  const res = await fetch(`${CDP_ENDPOINT}/json/list`, {
    signal: AbortSignal.timeout(2000),
  });
  if (!res.ok) {
    throw new Error(`CDP /json/list returned ${res.status}`);
  }
  const targets = await res.json();
  if (!Array.isArray(targets)) {
    throw new Error("Invalid CDP /json/list response");
  }
  const pages = targets.filter(
    (t) => t && t.type === "page" && typeof t.webSocketDebuggerUrl === "string",
  );
  const preferred =
    pages.find((t) => typeof t.url === "string" && !t.url.startsWith("chrome-extension://")) ||
    pages[0];
  if (!preferred) {
    throw new Error("No active browser page target found for video recording");
  }
  return preferred;
}

function openCdpPageSocket(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const pending = new Map();
    let nextId = 1;
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { ws.close(); } catch {}
        reject(new Error("Timed out connecting to CDP page WebSocket"));
      }
    }, 10_000);

    const api = {
      ws,
      onEvent: null,
      onClose: null,
      send(method, params = {}) {
        const id = nextId++;
        return new Promise((res, rej) => {
          if (ws.readyState !== WebSocket.OPEN) {
            rej(new Error("CDP WebSocket is not open"));
            return;
          }
          pending.set(id, { res, rej });
          ws.send(JSON.stringify({ id, method, params }));
        });
      },
      sendNoWait(method, params = {}) {
        if (ws.readyState !== WebSocket.OPEN) return;
        const id = nextId++;
        ws.send(JSON.stringify({ id, method, params }));
      },
      close() {
        for (const [, p] of pending) {
          p.rej(new Error("CDP socket closed"));
        }
        pending.clear();
        try { ws.close(); } catch {}
      },
    };

    ws.addEventListener("open", () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(api);
      }
    });

    ws.addEventListener("message", (ev) => {
      let msg;
      try {
        msg = JSON.parse(typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString("utf8"));
      } catch {
        return;
      }
      if (typeof msg.id === "number" && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) {
          rej(new Error(msg.error.message || JSON.stringify(msg.error)));
        } else {
          res(msg.result);
        }
      } else if (typeof msg.method === "string" && typeof api.onEvent === "function") {
        api.onEvent(msg.method, msg.params || {});
      }
    });

    ws.addEventListener("error", () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error("CDP page WebSocket connection error"));
      }
    });

    ws.addEventListener("close", () => {
      for (const [, p] of pending) {
        p.rej(new Error("CDP WebSocket closed"));
      }
      pending.clear();
      if (typeof api.onClose === "function") {
        api.onClose();
      }
    });
  });
}

export async function startVideoRecording(params) {
  if (activeRecording) {
    const err = new Error(
      `A recording (${activeRecording.recordingId}) is already in progress on this browser instance. Stop it first.`,
    );
    err.statusCode = 409;
    throw err;
  }

  const recordingId =
    typeof params?.recordingId === "string" && RECORDING_ID_RE.test(params.recordingId.trim())
      ? params.recordingId.trim()
      : `rec_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  const format = params?.format === "webm" ? "webm" : "mp4";
  const contentType = format === "webm" ? "video/webm" : "video/mp4";
  const fps = Math.max(5, Math.min(30, Math.round(Number(params?.fps) || 15)));
  const quality = Math.max(30, Math.min(100, Math.round(Number(params?.quality) || 80)));
  const maxWidth =
    typeof params?.maxWidth === "number" && Number.isFinite(params.maxWidth)
      ? Math.max(320, Math.min(3840, Math.round(params.maxWidth)))
      : undefined;
  const maxHeight =
    typeof params?.maxHeight === "number" && Number.isFinite(params.maxHeight)
      ? Math.max(240, Math.min(2160, Math.round(params.maxHeight)))
      : undefined;
  const maxDurationSec = Math.max(
    5,
    Math.min(900, Math.round(Number(params?.maxDurationSec) || 300)),
  );

  await waitForCdpReady();
  await ensureBrowsishTabOpen();
  await fs.mkdir(RECORDINGS_DIR, { recursive: true });

  const target = await pickActivePageTarget();
  const outPath = path.join(RECORDINGS_DIR, `${recordingId}.${format}`);

  const ffmpegArgs =
    format === "webm"
      ? [
          "-y",
          "-loglevel",
          "error",
          "-f",
          "image2pipe",
          "-vcodec",
          "mjpeg",
          "-r",
          String(fps),
          "-i",
          "pipe:0",
          "-vf",
          "scale=trunc(iw/2)*2:trunc(ih/2)*2",
          "-c:v",
          "libvpx",
          "-deadline",
          "realtime",
          "-cpu-used",
          "8",
          "-b:v",
          "1M",
          outPath,
        ]
      : [
          "-y",
          "-loglevel",
          "error",
          "-f",
          "image2pipe",
          "-vcodec",
          "mjpeg",
          "-r",
          String(fps),
          "-i",
          "pipe:0",
          "-vf",
          "scale=trunc(iw/2)*2:trunc(ih/2)*2",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-pix_fmt",
          "yuv420p",
          "-movflags",
          "+faststart",
          outPath,
        ];

  const ffmpegProc = spawn(FFMPEG_BIN, ffmpegArgs, {
    stdio: ["pipe", "ignore", "pipe"],
  });
  let ffmpegStderr = "";
  ffmpegProc.stderr?.on("data", (chunk) => {
    if (ffmpegStderr.length < 8192) {
      ffmpegStderr += chunk.toString("utf8");
    }
  });
  ffmpegProc.stdin?.on("error", () => {
    // Ignore EPIPE when stopping early.
  });

  const ffmpegExitPromise = new Promise((resolve) => {
    ffmpegProc.on("close", (code, signal) => resolve({ code, signal }));
    ffmpegProc.on("error", (err) => resolve({ code: -1, error: err }));
  });

  const rec = {
    recordingId,
    format,
    contentType,
    fps,
    quality,
    maxWidth,
    maxHeight,
    maxDurationSec,
    outPath,
    startedAt: Date.now(),
    targetUrl: target.url || "",
    targetTitle: target.title || "",
    ffmpegProc,
    ffmpegExitPromise,
    getStderr: () => ffmpegStderr,
    cdp: null,
    latestFrame: null,
    framesWritten: 0,
    cdpFramesReceived: 0,
    stdinBackpressured: false,
    pumpTimer: null,
    autoStopTimer: null,
    stopping: false,
    stopPromise: null,
  };

  async function attachTarget(targetWsUrl) {
    const cdp = await openCdpPageSocket(targetWsUrl);
    rec.cdp = cdp;
    cdp.onEvent = (method, evParams) => {
      if (method === "Page.screencastFrame" && typeof evParams.data === "string") {
        cdp.sendNoWait("Page.screencastFrameAck", { sessionId: evParams.sessionId });
        rec.latestFrame = Buffer.from(evParams.data, "base64");
        rec.cdpFramesReceived++;
      }
    };
    cdp.onClose = () => {
      if (rec.stopping || activeRecording !== rec) return;
      // Attempt to re-attach if the page/tab switched mid-recording.
      setTimeout(async () => {
        if (rec.stopping || activeRecording !== rec) return;
        try {
          const nextTarget = await pickActivePageTarget();
          await attachTarget(nextTarget.webSocketDebuggerUrl);
        } catch {
          // Will continue repeating last known frame until stopped.
        }
      }, 250);
    };

    await cdp.send("Page.enable");
    // Capture an immediate first frame so static pages still record smoothly.
    try {
      const initial = await cdp.send("Page.captureScreenshot", {
        format: "jpeg",
        quality: rec.quality,
      });
      if (initial && typeof initial.data === "string") {
        rec.latestFrame = Buffer.from(initial.data, "base64");
      }
    } catch {
      // Non-fatal; screencast frames will arrive shortly.
    }
    await cdp.send("Page.startScreencast", {
      format: "jpeg",
      quality: rec.quality,
      everyNthFrame: 1,
      ...(rec.maxWidth ? { maxWidth: rec.maxWidth } : {}),
      ...(rec.maxHeight ? { maxHeight: rec.maxHeight } : {}),
    });
  }

  try {
    await attachTarget(target.webSocketDebuggerUrl);
  } catch (err) {
    try { ffmpegProc.kill("SIGKILL"); } catch {}
    await fs.unlink(outPath).catch(() => {});
    throw err;
  }

  const writeFrame = (buf) => {
    if (rec.stopping || !rec.ffmpegProc.stdin || rec.ffmpegProc.stdin.destroyed) return;
    if (rec.stdinBackpressured) return;
    const ok = rec.ffmpegProc.stdin.write(buf);
    rec.framesWritten++;
    if (!ok) {
      rec.stdinBackpressured = true;
      rec.ffmpegProc.stdin.once("drain", () => {
        rec.stdinBackpressured = false;
      });
    }
  };

  if (rec.latestFrame) {
    writeFrame(rec.latestFrame);
  }

  const intervalMs = Math.max(33, Math.round(1000 / fps));
  rec.pumpTimer = setInterval(() => {
    if (rec.latestFrame) {
      writeFrame(rec.latestFrame);
    }
  }, intervalMs);

  rec.autoStopTimer = setTimeout(() => {
    if (activeRecording === rec && !rec.stopping) {
      void stopVideoRecording(rec.recordingId).catch(() => {});
    }
  }, maxDurationSec * 1000);

  activeRecording = rec;
  return {
    ok: true,
    recordingId: rec.recordingId,
    format: rec.format,
    contentType: rec.contentType,
    fps: rec.fps,
    quality: rec.quality,
    maxDurationSec: rec.maxDurationSec,
    startedAt: rec.startedAt,
    targetUrl: rec.targetUrl,
    targetTitle: rec.targetTitle,
  };
}

export function getVideoRecordingStatus() {
  if (!activeRecording) {
    return { active: false };
  }
  return {
    active: true,
    recording: {
      recordingId: activeRecording.recordingId,
      format: activeRecording.format,
      contentType: activeRecording.contentType,
      fps: activeRecording.fps,
      startedAt: activeRecording.startedAt,
      elapsedMs: Math.max(0, Date.now() - activeRecording.startedAt),
      framesWritten: activeRecording.framesWritten,
      cdpFramesReceived: activeRecording.cdpFramesReceived,
      targetUrl: activeRecording.targetUrl,
    },
  };
}

export async function stopVideoRecording(expectedId) {
  const rec = activeRecording;
  if (!rec) {
    // If the recording already auto-stopped, return its finalized metadata if present.
    if (expectedId && completedRecordings.has(expectedId)) {
      return completedRecordings.get(expectedId).meta;
    }
    const err = new Error("No video recording is currently active on this browser instance");
    err.statusCode = 404;
    throw err;
  }
  if (expectedId && rec.recordingId !== expectedId) {
    const err = new Error(
      `Active recording is "${rec.recordingId}", not "${expectedId}"`,
    );
    err.statusCode = 409;
    throw err;
  }
  if (rec.stopPromise) {
    return rec.stopPromise;
  }

  rec.stopping = true;
  rec.stopPromise = (async () => {
    if (rec.pumpTimer) {
      clearInterval(rec.pumpTimer);
      rec.pumpTimer = null;
    }
    if (rec.autoStopTimer) {
      clearTimeout(rec.autoStopTimer);
      rec.autoStopTimer = null;
    }

    // Grab one final screenshot if we haven't captured any frame yet.
    if (!rec.latestFrame && rec.cdp) {
      try {
        const snap = await rec.cdp.send("Page.captureScreenshot", {
          format: "jpeg",
          quality: rec.quality,
        });
        if (snap && typeof snap.data === "string") {
          rec.latestFrame = Buffer.from(snap.data, "base64");
        }
      } catch {
        // ignore
      }
    }

    if (rec.cdp) {
      await rec.cdp.send("Page.stopScreencast").catch(() => {});
      rec.cdp.close();
      rec.cdp = null;
    }

    if (rec.ffmpegProc.stdin && !rec.ffmpegProc.stdin.destroyed) {
      if (rec.framesWritten < 2 && rec.latestFrame) {
        while (rec.framesWritten < 2) {
          rec.ffmpegProc.stdin.write(rec.latestFrame);
          rec.framesWritten++;
        }
      }
      rec.ffmpegProc.stdin.end();
    }

    const exitRes = await Promise.race([
      rec.ffmpegExitPromise,
      sleep(30_000).then(() => ({ timeout: true })),
    ]);
    if (exitRes.timeout) {
      try { rec.ffmpegProc.kill("SIGKILL"); } catch {}
      throw new Error("Timed out finalizing video encoding in ffmpeg");
    }
    if (exitRes.code !== 0) {
      await fs.unlink(rec.outPath).catch(() => {});
      throw new Error(
        `ffmpeg exited with code ${exitRes.code}: ${rec.getStderr().trim() || "unknown error"}`,
      );
    }

    const stat = await fs.stat(rec.outPath);
    const endedAt = Date.now();
    const meta = {
      ok: true,
      recordingId: rec.recordingId,
      format: rec.format,
      contentType: rec.contentType,
      fps: rec.fps,
      sizeBytes: stat.size,
      durationMs: Math.max(0, endedAt - rec.startedAt),
      framesWritten: rec.framesWritten,
      cdpFramesReceived: rec.cdpFramesReceived,
      startedAt: rec.startedAt,
      endedAt,
    };

    completedRecordings.set(rec.recordingId, {
      filePath: rec.outPath,
      contentType: rec.contentType,
      meta,
    });
    return meta;
  })().finally(() => {
    if (activeRecording === rec) {
      activeRecording = null;
    }
  });

  return rec.stopPromise;
}


/** Stops any active recording without finalizing it (process shutdown). */
export function abortVideoRecording() {
  if (!activeRecording) return;
  try {
    if (activeRecording.pumpTimer) clearInterval(activeRecording.pumpTimer);
    if (activeRecording.autoStopTimer) clearTimeout(activeRecording.autoStopTimer);
    activeRecording.cdp?.close();
    activeRecording.ffmpegProc?.kill("SIGTERM");
  } catch {
    // ignore
  }
  activeRecording = null;
}
