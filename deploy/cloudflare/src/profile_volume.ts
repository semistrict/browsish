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

export interface ProfileVolumeEnv {
  /** `s3://BUCKET/PREFIX` of the cladefs bucket. */
  CLADEFS_BUCKET_URL?: string;
  /** The bucket's S3 endpoint (R2: `https://ACCOUNT.r2.cloudflarestorage.com`). */
  CLADEFS_S3_ENDPOINT?: string;
  CLADEFS_AWS_ACCESS_KEY_ID?: string;
  CLADEFS_AWS_SECRET_ACCESS_KEY?: string;
  /** 64 hex digits: wraps every cell's keys; R2 never holds it. */
  CLADEFS_MASTER_KEY?: string;
}

type Configured = Required<ProfileVolumeEnv>;

function configured(env: ProfileVolumeEnv): Configured | null {
  const {
    CLADEFS_BUCKET_URL,
    CLADEFS_S3_ENDPOINT,
    CLADEFS_AWS_ACCESS_KEY_ID,
    CLADEFS_AWS_SECRET_ACCESS_KEY,
    CLADEFS_MASTER_KEY,
  } = env;
  if (
    !CLADEFS_BUCKET_URL ||
    !CLADEFS_S3_ENDPOINT ||
    !CLADEFS_AWS_ACCESS_KEY_ID ||
    !CLADEFS_AWS_SECRET_ACCESS_KEY ||
    !CLADEFS_MASTER_KEY
  ) {
    return null;
  }
  return {
    CLADEFS_BUCKET_URL,
    CLADEFS_S3_ENDPOINT,
    CLADEFS_AWS_ACCESS_KEY_ID,
    CLADEFS_AWS_SECRET_ACCESS_KEY,
    CLADEFS_MASTER_KEY,
  };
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
  return {
    BROWSISH_VOLUME: "cladefs",
    ...(cell
      ? {
          BROWSISH_VOLUME_CELL: cell,
          BROWSISH_VOLUME_CAPACITY: String(PROFILE_VOLUME_CAPACITY_BYTES),
        }
      : {}),
    CLADEFS_BUCKET_URL: c.CLADEFS_BUCKET_URL,
    AWS_ENDPOINT: c.CLADEFS_S3_ENDPOINT,
    AWS_REGION: "auto",
    AWS_ACCESS_KEY_ID: c.CLADEFS_AWS_ACCESS_KEY_ID,
    AWS_SECRET_ACCESS_KEY: c.CLADEFS_AWS_SECRET_ACCESS_KEY,
    CLADEFS_MASTER_KEY: c.CLADEFS_MASTER_KEY,
    CLADEFSD_TOKEN: String(token),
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

/**
 * The volume commands of a running container (container/browsish-volume). Commands that start
 * cladefsd or take a cell need the boot's environment (`profileVolumeBootEnv`), which exec'd
 * commands do not inherit from the container's start: pass it as `bootEnv`.
 */
export class ProfileVolume {
  constructor(
    private readonly container: Container,
    private readonly bootEnv?: Record<string, string>,
  ) {}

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

  /** Reads the attach phase timing written by `browsish-volume attach`, if available. */
  async readAttachTiming(): Promise<string | null> {
    try {
      const proc = await this.container.exec(["cat", "/run/browsish/attach_timing"], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, exitCode] = await Promise.all([
        proc.stdout ? new Response(proc.stdout).text() : Promise.resolve(""),
        proc.exitCode,
      ]);
      const timing = stdout.trim();
      return exitCode === 0 && timing ? timing : null;
    } catch {
      return null;
    }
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
