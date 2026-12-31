import type { ContainerExecRunner } from "@browsish/control-plane/profile_volume";
// browsish's runtime as a cladefs version (container/browsish-runtime): the full image ("browsish")
// imported once per image, then booted by the small boot image ("boot"), which forks and mounts it,
// so that a host pulls tens of MB rather than the full image.
//
// One Durable Object, RUNTIME_IMPORTER_ID, imports each new full image: it imports the image's
// root filesystem in a container of that image, then boots the version twice (the first boot
// records what a boot reads, which every later boot prefetches; the second shows what a boot
// takes then) and only then records it in R2 under the image's ref. Until a version is recorded,
// browsers boot the full image as before, so a failed import costs speed, never a boot.

/** The importer's Durable Object name: never a browser's (INSTANCE_ID_RE refuses `~`). */
export const RUNTIME_IMPORTER_ID = "~runtime-importer";

/** The runtime cell's capacity: room for the full image (~2 GB) to grow. Sparse. */
export const RUNTIME_CAPACITY_BYTES = 8 * 1024 ** 3;

/** Boots of a new version before it is recorded: the first records boot evidence. */
export const RUNTIME_WARMUP_BOOTS = 2;

/** The server can be healthy while its unprivileged process cannot read the web client. */
export async function checkRuntimeClient(get: (path: string) => Promise<Response>): Promise<void> {
  const page = await get("/");
  if (!page.ok) throw new Error(`Browser page returned HTTP ${page.status}`);
  const html = await page.text();
  const script = html.match(/<script\b[^>]*\bsrc=["']\.?(\/assets\/[\w.-]+\.js)["']/i)?.[1];
  if (!script || !html.includes("<canvas")) throw new Error("Browser page is missing its viewer");
  const bundle = await get(script);
  if (!bundle.ok || !bundle.headers.get("content-type")?.includes("javascript")) {
    await bundle.body?.cancel();
    throw new Error(`Browser script ${script} unavailable (HTTP ${bundle.status})`);
  }
  if (!(await bundle.arrayBuffer()).byteLength) throw new Error(`Browser script ${script} is empty`);
}

/**
 * How long a warm-up boot keeps running from its start: past cladefs's 15 s boot evidence window
 * (which opens when the fork is mounted), so that the whole window is recorded.
 */
export const RUNTIME_WARMUP_HOLD_MS = 20_000;

/** Imports of one image before giving up on it for RUNTIME_RETRY_AFTER_MS. */
export const RUNTIME_IMPORT_ATTEMPTS = 3;
export const RUNTIME_RETRY_DELAY_MS = 30_000;
export const RUNTIME_RETRY_AFTER_MS = 30 * 60_000;
/** An import (alarms run 15 minutes at most) not finished by now was cut short. */
export const RUNTIME_IMPORT_STALE_MS = 20 * 60_000;

export interface RuntimeVersion {
  /** `TENANT/CELL` of the imported cell. */
  cell: string;
  /** The version's ID, in hexadecimal. */
  version: string;
}

export interface RuntimeWarmup {
  /** From the container's start to Chrome answering /healthz. */
  healthzMs: number;
  /** `browsish-runtime boot`'s own phases (`daemon=… fork=… mount=…`), if it wrote them. */
  timing: string | null;
}

/** A full image's runtime version, ready to boot. */
export interface RuntimeRecord extends RuntimeVersion {
  imageRef: string;
  importedAt: number;
  importMs: number;
  warmups: RuntimeWarmup[];
}

/** The importer's progress on the current full image. */
export interface RuntimeImportJob {
  imageRef: string;
  state: "importing" | "failed";
  startedAt: number;
  /** Failed attempts on this image so far. */
  attempts: number;
  finishedAt?: number;
  error?: string;
}

/** What GET /_browsish/runtime answers (no cells, no errors: it answers anyone). */
export type RuntimeStatus =
  | { state: "ready"; importedAt: number; importMs: number; warmupsMs: number[] }
  | { state: "importing"; startedAt: number; attempts: number }
  | { state: "failed"; attempts: number; finishedAt: number | null };

/** What the importer does when asked for the current full image's runtime and none is recorded. */
export function importAction(
  job: RuntimeImportJob | null,
  imageRef: string,
  now: number,
): "start" | "wait" {
  if (!job || job.imageRef !== imageRef) return "start";
  if (job.state === "importing") {
    return now - job.startedAt < RUNTIME_IMPORT_STALE_MS ? "wait" : "start";
  }
  // Failed: the alarm retries until the attempts run out, then nothing until a while later.
  if (job.attempts < RUNTIME_IMPORT_ATTEMPTS) return "wait";
  return now - (job.finishedAt ?? 0) < RUNTIME_RETRY_AFTER_MS ? "wait" : "start";
}

export function runtimeStatusOf(record: RuntimeRecord | null, job: RuntimeImportJob | null): RuntimeStatus {
  if (record) {
    return {
      state: "ready",
      importedAt: record.importedAt,
      importMs: record.importMs,
      warmupsMs: record.warmups.map((w) => w.healthzMs),
    };
  }
  if (job?.state === "failed" && job.attempts >= RUNTIME_IMPORT_ATTEMPTS) {
    return { state: "failed", attempts: job.attempts, finishedAt: job.finishedAt ?? null };
  }
  return { state: "importing", startedAt: job?.startedAt ?? Date.now(), attempts: job?.attempts ?? 0 };
}

const MADE_RE = /^made ([0-9A-Za-z]+\/[0-9A-Za-z]+) ([0-9a-fA-F]+)$/m;

/** The version `browsish-runtime import` made, from its output. */
export function parseImportOutput(stdout: string): RuntimeVersion {
  const made = MADE_RE.exec(stdout);
  if (!made) {
    throw new Error(`browsish-runtime import printed no version: ${JSON.stringify(stdout.slice(-300))}`);
  }
  return { cell: made[1], version: made[2] };
}

/** The boot image's environment for booting `runtime` (on top of profileVolumeBootEnv's). */
export function runtimeBootEnv(runtime: RuntimeVersion): Record<string, string> {
  return { BROWSISH_RUNTIME_CELL: runtime.cell, BROWSISH_RUNTIME_VERSION: runtime.version };
}

/** Where R2 keeps the runtime of the full image `imageRef` (outside cladefs's own `cladefs/`). */
export async function runtimeRecordKey(imageRef: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(imageRef)));
  const hex = Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
  return `runtimes/${hex}.json`;
}

function isRuntimeRecord(value: unknown, imageRef: string): value is RuntimeRecord {
  const r = value as Partial<RuntimeRecord> | null;
  return (
    typeof r === "object" &&
    r !== null &&
    r.imageRef === imageRef &&
    typeof r.cell === "string" &&
    MADE_RE.test(`made ${r.cell} ${r.version}`) &&
    typeof r.importedAt === "number" &&
    typeof r.importMs === "number" &&
    Array.isArray(r.warmups)
  );
}

export async function readRuntimeRecord(bucket: R2Bucket, imageRef: string): Promise<RuntimeRecord | null> {
  const object = await bucket.get(await runtimeRecordKey(imageRef));
  if (!object) return null;
  const parsed: unknown = JSON.parse(await object.text());
  return isRuntimeRecord(parsed, imageRef) ? parsed : null;
}

export async function writeRuntimeRecord(bucket: R2Bucket, record: RuntimeRecord): Promise<void> {
  await bucket.put(await runtimeRecordKey(record.imageRef), JSON.stringify(record), {
    httpMetadata: { contentType: "application/json" },
  });
}

/** A record a Durable Object stored, null for anything else or another image's. */
export function parseStoredRecord(raw: string | null, imageRef: string): RuntimeRecord | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRuntimeRecord(parsed, imageRef) ? parsed : null;
  } catch {
    return null;
  }
}

/** A job the importer stored, null for anything else. */
export function parseStoredJob(raw: string | null): RuntimeImportJob | null {
  if (!raw) return null;
  try {
    const job = JSON.parse(raw) as Partial<RuntimeImportJob>;
    return typeof job.imageRef === "string" &&
      (job.state === "importing" || job.state === "failed") &&
      typeof job.startedAt === "number" &&
      typeof job.attempts === "number"
      ? (job as RuntimeImportJob)
      : null;
  } catch {
    return null;
  }
}

const RUNTIME_CTL = "/usr/local/bin/browsish-runtime";

/**
 * The runtime's commands in a running container (container/browsish-runtime). `import` starts
 * cladefsd, so it needs the boot's environment (`profileVolumeBootEnv`): pass it as `bootEnv`.
 */
export class RuntimeCommands {
  private readonly container: ContainerExecRunner;
  private readonly bootEnv?: Record<string, string>;

  constructor(container: ContainerExecRunner, bootEnv?: Record<string, string>) {
    this.container = container;
    this.bootEnv = bootEnv;
  }

  /** In a container of the full image: imports it, in R2 once this returns. */
  async import(): Promise<RuntimeVersion> {
    const { stdout, stderr, exitCode } = await this.exec([
      RUNTIME_CTL,
      "import",
      String(RUNTIME_CAPACITY_BYTES),
    ]);
    if (exitCode !== 0) {
      throw new Error(`browsish-runtime import exited ${exitCode}: ${stderr.trim().slice(-600)}`);
    }
    return parseImportOutput(stdout);
  }

  /** In a boot image's container: whether the runtime is laid over its root yet. */
  async ready(): Promise<boolean> {
    return (await this.exec(["test", "-f", "/run/browsish/runtime_ready"])).exitCode === 0;
  }

  /** In a boot image's container: the boot's phases (`daemon=… fork=… mount=…`), if written. */
  async timing(): Promise<string | null> {
    const { stdout, exitCode } = await this.exec(["cat", "/run/browsish/runtime_timing"]);
    return exitCode === 0 && stdout.trim() ? stdout.trim() : null;
  }

  private async exec(argv: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    const proc = await this.container.exec(argv, {
      ...(this.bootEnv ? { env: this.bootEnv } : {}),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      proc.stdout ? new Response(proc.stdout).text() : Promise.resolve(""),
      proc.stderr ? new Response(proc.stderr).text() : Promise.resolve(""),
      proc.exitCode,
    ]);
    return { stdout, stderr, exitCode };
  }
}
