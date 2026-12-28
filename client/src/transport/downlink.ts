// A segment's average bitrate says how much the player asked for, not how much the
// link could carry. Time a short continuous transfer through the same edge instead.
const PROBE_BYTES = 192 * 1024;
const MAX_KBPS = 100_000;
const REFRESH_MS = 120_000;

export async function measureDownlink(
  response: Response,
  now = () => performance.now(),
  requestedAt = now(),
): Promise<number> {
  if (!response.ok || !response.body || response.headers.get("content-type") !== "application/octet-stream") {
    throw new Error("Downlink probe unavailable");
  }
  const reader = response.body.getReader();
  let first = 0;
  let start = 0;
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!bytes) {
      // Exclude DNS, handshake, round trip and the first burst.
      first = value.byteLength;
      start = now();
    }
    bytes += value.byteLength;
    if (bytes > PROBE_BYTES) {
      await reader.cancel();
      throw new Error("Oversized downlink probe");
    }
  }
  if (bytes !== PROBE_BYTES) throw new Error("Incomplete downlink probe");
  // During startup (and on WebKit) JS may get the entire body in one read. Use the
  // network clock even then. Ignore an earlier fetch of the same path on reconnect.
  const entry = performance.getEntriesByName(response.url, "resource").at(-1) as PerformanceResourceTiming | undefined;
  let elapsed = now() - start;
  let transferred = bytes - first;
  let edgeBuffered = false;
  if (entry && entry.startTime >= requestedAt - 1 && entry.responseStart > 0 && entry.responseEnd > entry.responseStart) {
    elapsed = entry.responseEnd - entry.responseStart;
    transferred = bytes;
    const ttfb = entry.responseStart - entry.startTime;
    // On high-RTT / congested links an edge proxy can buffer the whole 192 KiB
    // response over several seconds and flush headers + body in a quick burst.
    // Don't mistake that local burst for end-to-end container throughput.
    if (ttfb > 1200 && elapsed < ttfb * 0.5) {
      edgeBuffered = true;
    }
  }
  // If even our maximum reportable rate couldn't transfer this many bytes
  // in the measured window, we may just be timing a buffered handoff. Use
  // the whole fetch as a conservative estimate, including on the first probe.
  if (edgeBuffered || transferred < bytes / 2 || elapsed < (transferred * 8) / MAX_KBPS) {
    elapsed = entry && entry.startTime >= requestedAt - 1 && entry.responseEnd > entry.startTime
      ? entry.responseEnd - entry.startTime
      : now() - requestedAt;
    transferred = bytes;
  }
  return Math.max(256, Math.min(MAX_KBPS, Math.round((transferred * 8) / Math.max(1, elapsed))));
}

/** The same web UI measures the path for web and native viewers. */
export class Downlink {
  private active: AbortController | null = null;
  private connected = false;
  private measuredAt = -Infinity;
  kbps = 0;
  private firstByteMs = 0;

  // WebKit has no Network Information API. Time to the probe headers is
  // a rough upper bound there, including any edge and server delay.
  get roundTripMs(): number {
    const connection = (navigator as Navigator & { connection?: { rtt?: number } }).connection;
    return connection?.rtt || this.firstByteMs;
  }

  private readonly url: string;
  private readonly report: (kbps: number) => void;

  constructor(url: string, report: (kbps: number) => void) {
    this.url = url;
    this.report = report;
    const connection = (navigator as Navigator & { connection?: EventTarget }).connection;
    connection?.addEventListener("change", () => this.refresh(30_000));
    window.addEventListener("online", () => this.refresh(0));
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) this.refresh(REFRESH_MS);
    });
    window.setInterval(() => {
      if (!document.hidden) {
        // Re-check sooner while constrained so a transient startup congestion
        // doesn't lock a fast link at 256 kbps for two full minutes.
        this.refresh(this.kbps > 0 && this.kbps < 1500 ? 30_000 : REFRESH_MS);
      }
    }, 30_000);
  }

  setConnected(connected: boolean): void {
    if (connected === this.connected) return;
    this.connected = connected;
    if (!connected) {
      this.active?.abort();
      this.active = null;
      return;
    }
    // A new socket needs its own report even when it reuses a recent sample.
    if (this.kbps) this.report(this.kbps);
    this.refresh(30_000);
  }

  private async refresh(maxAge: number): Promise<void> {
    if (!this.connected || this.active || performance.now() - this.measuredAt < maxAge) return;
    const ctrl = new AbortController();
    this.active = ctrl;
    let timedOut = false;
    const timeout = window.setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, 10_000);
    try {
      const requestedAt = performance.now();
      const res = await fetch(this.url, { signal: ctrl.signal, cache: "no-store", priority: "low" });
      const firstByteMs = performance.now() - requestedAt;
      const kbps = await measureDownlink(res, () => performance.now(), requestedAt);
      if (ctrl.signal.aborted) return;
      this.firstByteMs = firstByteMs;
      this.measuredAt = performance.now();
      // Ignore small fluctuations. Changing the remote network conditions resets the
      // player's estimate and can interrupt a transfer already in progress.
      if (Math.abs(kbps - this.kbps) > this.kbps * 0.15) {
        this.kbps = kbps;
        this.report(kbps);
      }
    } catch {
      // A 192 KiB probe that could not finish in 10 s (< 160 kbps) while still
      // connected means the link is severely congested; back off instead of
      // keeping a stale multi-megabit estimate that keeps overflowing the pipe.
      if (timedOut && this.connected) {
        this.measuredAt = performance.now();
        const next = this.kbps > 512 ? Math.max(256, Math.round(this.kbps / 2)) : 256;
        if (next !== this.kbps) {
          this.kbps = next;
          this.report(next);
        }
      }
    } finally {
      window.clearTimeout(timeout);
      if (this.active === ctrl) this.active = null;
    }
  }
}
