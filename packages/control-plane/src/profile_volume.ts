// The browser profile's volume: an XFS filesystem on a cladefs disk cell whose data lives in R2,
// mounted at /data in the container (container/browsish-volume). The container image stays
// disposable: every start can boot the latest image, and the profile follows as the cell.
//
// The Durable Object keeps the cell's name and a placement token, which only grows: each boot's
// cladefs host takes the cell with a token greater than every earlier boot's, so a container that
// was cut off can never write the cell again behind its successor.

/** The disk the profile sees. Sparse: R2 and the container's disk hold only what is written. */
export const PROFILE_VOLUME_CAPACITY_BYTES = 32 * 1024 ** 3;

const VOLUME_CTL = "/usr/local/bin/browsish-volume";

/**
 * Where R2 keeps a browser's boot diagnostics: the last cold boot's cladefsd log (replaced at every
 * boot) and the survey of its profile (made once).
 */
export function bootDiagnosticsKeys(instanceId: string): { bootLog: string; survey: string } {
  const dir = `diagnostics/${encodeURIComponent(instanceId)}`;
  return { bootLog: `${dir}/boot-cladefsd.log`, survey: `${dir}/profile-survey.txt` };
}

export interface ProfileVolumeEnv {
  /** `s3://BUCKET/PREFIX` (R2/S3) or `gs://BUCKET/PREFIX` (native GCS) of the cladefs bucket. */
  CLADEFS_BUCKET_URL?: string;
  /** The bucket's S3 endpoint (required for `s3://`, e.g. R2 `https://ACCOUNT.r2.cloudflarestorage.com`). */
  CLADEFS_S3_ENDPOINT?: string;
  CLADEFS_AWS_REGION?: string;
  CLADEFS_AWS_ACCESS_KEY_ID?: string;
  CLADEFS_AWS_SECRET_ACCESS_KEY?: string;
  /** Scoped GCP service-account JSON key for native `gs://` cladefs buckets. */
  CLADEFS_GCP_SERVICE_ACCOUNT_KEY?: string;
  /** 64 hex digits: wraps every cell's keys; object storage never holds it. */
  CLADEFS_MASTER_KEY?: string;
}

export interface ContainerExecProcess {
  readonly stdout?: ReadableStream<Uint8Array> | null;
  readonly stderr?: ReadableStream<Uint8Array> | null;
  readonly exitCode: Promise<number>;
}

export interface ContainerExecRunner {
  exec(
    args: string[],
    options?: {
      env?: Record<string, string>;
      stdout?: "pipe" | "ignore";
      stderr?: "pipe" | "ignore";
    },
  ): Promise<ContainerExecProcess>;
}

type Configured =
  | {
      kind: "gs";
      CLADEFS_BUCKET_URL: string;
      CLADEFS_MASTER_KEY: string;
      CLADEFS_GCP_SERVICE_ACCOUNT_KEY?: string;
    }
  | {
      kind: "s3";
      CLADEFS_BUCKET_URL: string;
      CLADEFS_S3_ENDPOINT: string;
      CLADEFS_AWS_REGION: string;
      CLADEFS_AWS_ACCESS_KEY_ID: string;
      CLADEFS_AWS_SECRET_ACCESS_KEY: string;
      CLADEFS_MASTER_KEY: string;
    };

function configured(env: ProfileVolumeEnv): Configured | null {
  const {
    CLADEFS_BUCKET_URL,
    CLADEFS_S3_ENDPOINT,
    CLADEFS_AWS_REGION,
    CLADEFS_AWS_ACCESS_KEY_ID,
    CLADEFS_AWS_SECRET_ACCESS_KEY,
    CLADEFS_GCP_SERVICE_ACCOUNT_KEY,
    CLADEFS_MASTER_KEY,
  } = env;
  if (!CLADEFS_BUCKET_URL || !CLADEFS_MASTER_KEY) {
    return null;
  }
  if (CLADEFS_BUCKET_URL.startsWith("gs://")) {
    return {
      kind: "gs",
      CLADEFS_BUCKET_URL,
      CLADEFS_MASTER_KEY,
      ...(CLADEFS_GCP_SERVICE_ACCOUNT_KEY ? { CLADEFS_GCP_SERVICE_ACCOUNT_KEY } : {}),
    };
  }
  if (!CLADEFS_S3_ENDPOINT || !CLADEFS_AWS_ACCESS_KEY_ID || !CLADEFS_AWS_SECRET_ACCESS_KEY) {
    return null;
  }
  return {
    kind: "s3",
    CLADEFS_BUCKET_URL,
    CLADEFS_S3_ENDPOINT,
    CLADEFS_AWS_REGION: CLADEFS_AWS_REGION?.trim() || "auto",
    CLADEFS_AWS_ACCESS_KEY_ID,
    CLADEFS_AWS_SECRET_ACCESS_KEY,
    CLADEFS_MASTER_KEY,
  };
}

export function isProfileVolumeConfigured(env: ProfileVolumeEnv): boolean {
  return configured(env) !== null;
}

/**
 * The container environment of a boot whose volume is taken with placement token `token`.
 * Passing an already-formatted `cell` lets the container entrypoint attach `/data` directly on
 * boot without waiting for a Worker `exec` handshake.
 */
export function profileVolumeBootEnv(
  env: ProfileVolumeEnv,
  token: number,
  cell?: string,
): Record<string, string> {
  const c = configured(env);
  if (!c) {
    throw new Error("Profile volume is not configured (CLADEFS_* bindings missing)");
  }
  if (!Number.isSafeInteger(token) || token < 1) {
    throw new Error(`Invalid cladefs placement token ${token}`);
  }
  if (cell !== undefined) {
    checkCell(cell);
  }
  const common: Record<string, string> = {
    BROWSISH_VOLUME: "cladefs",
    ...(cell
      ? {
          BROWSISH_VOLUME_CELL: cell,
          BROWSISH_VOLUME_CAPACITY: String(PROFILE_VOLUME_CAPACITY_BYTES),
        }
      : {}),
    CLADEFS_BUCKET_URL: c.CLADEFS_BUCKET_URL,
    CLADEFS_MASTER_KEY: c.CLADEFS_MASTER_KEY,
    CLADEFSD_TOKEN: String(token),
  };
  if (c.kind === "gs") {
    return {
      ...common,
      ...(c.CLADEFS_GCP_SERVICE_ACCOUNT_KEY
        ? { GOOGLE_SERVICE_ACCOUNT_KEY: c.CLADEFS_GCP_SERVICE_ACCOUNT_KEY }
        : {}),
    };
  }
  return {
    ...common,
    AWS_ENDPOINT: c.CLADEFS_S3_ENDPOINT,
    AWS_REGION: c.CLADEFS_AWS_REGION,
    AWS_ACCESS_KEY_ID: c.CLADEFS_AWS_ACCESS_KEY_ID,
    AWS_SECRET_ACCESS_KEY: c.CLADEFS_AWS_SECRET_ACCESS_KEY,
  };
}

const CELL_RE = /^[0-9A-Za-z]+\/[0-9A-Za-z]+$/;

/** The byte count browsish-volume printed last, if any. */
function usedBytes(out: string): number | null {
  const n = Number(out.trim().split("\n").pop());
  return out.trim() && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function checkCell(cell: string): void {
  if (!CELL_RE.test(cell)) {
    throw new Error(`Invalid profile volume cell ${JSON.stringify(cell)}`);
  }
}

export interface DirectAttachTiming {
  /** Raw `browsish-volume attach` summary (`daemon=… take=… prep=… mount=… post=…`). */
  summary: string;
  /** Sum of the recorded attach phases in ms, when parseable. */
  attachMs: number | null;
  /** Elapsed ms inside the container from `attach_timing` mtime until the read exec ran. */
  sinceAttachMs: number | null;
  /** What cladefsd fetched and read from the attach's end until the read exec ran. */
  launchIo: LaunchIo | null;
}

/** cladefsd's counters' growth over a stretch of a boot (`cladefsctl counters`, one daemon). */
export interface LaunchIo {
  /** Bytes R2 sent, and the ranged GETs that sent them. */
  downloadedBytes: number;
  rangeGets: number;
  /** Reads of cells' data (the profile volume's and the runtime's), and their bytes. */
  reads: number;
  readBytes: number;
  /** Parts fetched ahead of reads by a boot prediction (the runtime's). */
  prefetches: number;
}

const LAUNCH_IO_COUNTERS = {
  downloadedBytes: "object_storage.downloaded_bytes",
  rangeGets: "object_storage.requests.get-range",
  reads: "reads",
  readBytes: "read_bytes",
  prefetches: "prefetches",
} as const satisfies Record<keyof LaunchIo, string>;

function parseCounters(text: string): Map<string, number> {
  const counters = new Map<string, number>();
  for (const line of text.split("\n")) {
    const [name, value] = line.trim().split(/\s+/);
    if (name && value !== undefined && /^\d+$/.test(value)) counters.set(name, Number(value));
  }
  return counters;
}

/** How much each LaunchIo counter grew between two `cladefsctl counters` outputs. */
export function launchIoBetween(before: string, after: string): LaunchIo | null {
  const a = parseCounters(before);
  const b = parseCounters(after);
  const io = {} as LaunchIo;
  for (const [key, name] of Object.entries(LAUNCH_IO_COUNTERS) as Array<[keyof LaunchIo, string]>) {
    const from = a.get(name);
    const to = b.get(name);
    if (from === undefined || to === undefined) return null;
    io[key] = to - from;
  }
  return io;
}

/** `gets=… downloaded=…MB reads=… read=…MB prefetches=…`, for the boot's log line. */
export function formatLaunchIo(io: LaunchIo | null): string {
  if (!io) return "n/a";
  const mb = (bytes: number) => (bytes / 1e6).toFixed(1);
  return `gets=${io.rangeGets} downloaded=${mb(io.downloadedBytes)}MB reads=${io.reads} read=${mb(io.readBytes)}MB prefetches=${io.prefetches}`;
}

export interface DirectBootBreakdown {
  vmBootMs: number;
  attachMs: number;
  launchMs: number;
}

export interface HealthzProbeSchedule {
  probeTimeoutMs: number;
  retryIntervalMs: number;
}

const ATTACH_PHASE_RE = /\b[a-z_]+=(\d+)ms\b/g;

/** Sums `key=Nms` phase timings printed by `browsish-volume attach`. */
export function parseAttachTimingMs(summary: string): number | null {
  let total = 0;
  let matched = 0;
  for (const match of summary.matchAll(ATTACH_PHASE_RE)) {
    total += Number(match[1]);
    matched += 1;
  }
  return matched > 0 ? total : null;
}

/**
 * Splits a `directAttach` cold boot's total Worker-measured wall time into container VM boot,
 * profile volume attach, and post-attach Chrome launch using container-relative timestamps
 * (immune to Worker/container clock skew).
 */
export function computeDirectBootBreakdown({
  totalMs,
  timing,
  execDelayMs,
}: {
  totalMs: number;
  timing: DirectAttachTiming;
  execDelayMs: number;
}): DirectBootBreakdown | null {
  if (timing.attachMs === null || timing.sinceAttachMs === null) {
    return null;
  }
  const attachMs = Math.max(0, Math.round(timing.attachMs));
  const nonAttachBudget = Math.max(0, Math.round(totalMs) - attachMs);
  const rawLaunchMs = Math.max(0, Math.round(timing.sinceAttachMs - Math.max(0, execDelayMs)));
  const launchMs = Math.min(rawLaunchMs, nonAttachBudget);
  const vmBootMs = Math.max(0, nonAttachBudget - launchMs);
  return { vmBootMs, attachMs, launchMs };
}

/**
 * Per-attempt timeout and retry cadence for `/healthz` polling.
 * Keeps individual probes short early in boot so a stalled pre-listen `port.fetch` never burns
 * 1.5s after Chromium is already up, then widens once boot is taking longer (cold image pull).
 */
export function healthzProbeSchedule(elapsedMs: number): HealthzProbeSchedule {
  if (elapsedMs < 15_000) {
    return { probeTimeoutMs: 400, retryIntervalMs: 50 };
  }
  return { probeTimeoutMs: 1500, retryIntervalMs: 250 };
}

/**
 * The volume commands of a running container (container/browsish-volume). Commands that start
 * cladefsd or take a cell need the boot's environment (`profileVolumeBootEnv`), which exec'd
 * commands do not inherit from the container's start: pass it as `bootEnv`.
 */
export class ProfileVolume {
  private readonly container: ContainerExecRunner;
  private readonly bootEnv?: Record<string, string>;

  constructor(container: ContainerExecRunner, bootEnv?: Record<string, string>) {
    this.container = container;
    this.bootEnv = bootEnv;
  }

  /** Makes a new cell, in R2 once this returns; its name, `TENANT/CELL`. */
  async create(): Promise<string> {
    const out = await this.run(["create", String(PROFILE_VOLUME_CAPACITY_BYTES)]);
    const cell = out.trim().split("\n").pop() ?? "";
    if (!CELL_RE.test(cell)) {
      throw new Error(`Unexpected browsish-volume create output: ${JSON.stringify(out)}`);
    }
    return cell;
  }

  /**
   * Takes `cell` onto the container and mounts it at /data. With `format`, it first makes the
   * cell's XFS filesystem, in R2 once this returns. With `release`, it also signals
   * `/run/browsish/migration_ready` in the same exec so the entrypoint launches Chrome at once.
   */
  async attach(
    cell: string,
    format: boolean,
    { release = false }: { release?: boolean } = {},
  ): Promise<string> {
    checkCell(cell);
    const out = await this.run([
      "attach",
      cell,
      String(PROFILE_VOLUME_CAPACITY_BYTES),
      ...(format ? ["format"] : []),
      ...(release ? ["ready"] : []),
    ]);
    return out.trim();
  }

  /** Flushes /data and returns once every commit of the cell is in R2; the bytes it uses. */
  async sync(): Promise<number | null> {
    return usedBytes(await this.run(["sync"]));
  }

  /**
   * Unmounts /data and returns once every commit of the cell is in R2; the bytes it used, or
   * null when it was unmounted already (a detach finishing an earlier one's upload).
   */
  async detach(): Promise<number | null> {
    return usedBytes(await this.run(["detach"]));
  }

  /** Whether /data is the volume, mounted. */
  async attached(): Promise<boolean> {
    const proc = await this.container.exec([VOLUME_CTL, "attached"]);
    return (await proc.exitCode) === 0;
  }

  /**
   * Reads the attach phase timing written by `browsish-volume attach` along with how many ms have
   * elapsed inside the container since `attach_timing` was written (for `vm` / `attach` / `launch`
   * phase breakdown without clock-skew assumptions), and what cladefsd fetched and read since.
   */
  async readBootTiming(): Promise<DirectAttachTiming | null> {
    try {
      const proc = await this.container.exec(
        [
          "sh",
          "-c",
          'now_ms=$(date +%s%3N); timing=$(cat /run/browsish/attach_timing 2>/dev/null) || exit 1; mtime=$(stat -c %y /run/browsish/attach_timing 2>/dev/null) && mtime_ms=$(date -d "$mtime" +%s%3N 2>/dev/null) || mtime_ms=0; printf "%s\n%s\n%s\n" "$timing" "$now_ms" "$mtime_ms"; echo ---; cat /run/browsish/attach_counters 2>/dev/null; echo ---; cladefsctl --config /run/cladefs/cladefs.toml counters 2>/dev/null',
        ],
        {
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [stdout, exitCode] = await Promise.all([
        proc.stdout ? new Response(proc.stdout).text() : Promise.resolve(""),
        proc.exitCode,
      ]);
      if (exitCode !== 0) return null;
      const [head = "", before = "", after = ""] = stdout.split(/^---$/m);
      const lines = head.trim().split("\n");
      const summary = (lines[0] ?? "").trim();
      if (!summary) return null;
      const nowMs = Number(lines[1] ?? "0");
      const mtimeMs = Number(lines[2] ?? "0");
      const sinceAttachMs =
        Number.isFinite(nowMs) && Number.isFinite(mtimeMs) && mtimeMs > 0 && nowMs >= mtimeMs
          ? nowMs - mtimeMs
          : null;
      return {
        summary,
        attachMs: parseAttachTimingMs(summary),
        sinceAttachMs,
        launchIo: launchIoBetween(before, after),
      };
    } catch {
      return null;
    }
  }

  /** cladefsd's counters, `---`, then its log: every GET from R2 and what boot evidence predicted. */
  async bootLog(): Promise<string> {
    return this.run(["boot-log"]);
  }

  /**
   * The cell's stat, `---`, then the largest directories of the profile. It reads every inode, the
   * cold ones from R2, so it runs once per profile and well after the boot.
   */
  async survey(): Promise<string> {
    return this.run(["survey"]);
  }

  /**
   * Deletes `cell` (detached first if attached here; taken onto this container otherwise). A cell
   * deleted already counts as deleted, so a delete whose answer was lost can be retried.
   */
  async delete(cell: string): Promise<void> {
    checkCell(cell);
    await this.run(["delete", cell, String(PROFILE_VOLUME_CAPACITY_BYTES)]);
  }

  private async run(args: string[]): Promise<string> {
    const proc = await this.container.exec([VOLUME_CTL, ...args], {
      ...(this.bootEnv ? { env: this.bootEnv } : {}),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      proc.stdout ? new Response(proc.stdout).text() : Promise.resolve(""),
      proc.stderr ? new Response(proc.stderr).text() : Promise.resolve(""),
      proc.exitCode,
    ]);
    if (exitCode !== 0) {
      throw new Error(
        `browsish-volume ${args[0]} exited ${exitCode}: ${stderr.trim().slice(-600)}`,
      );
    }
    return stdout;
  }
}
