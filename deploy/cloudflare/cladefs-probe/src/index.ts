import { DurableObject } from "cloudflare:workers";
import {
  ProfileVolume,
  profileVolumeBootEnv,
  type ProfileVolumeEnv,
} from "@browsish/control-plane/profile_volume";

// Instance type browsish runs on, so the probe sees the same kernel and disk.
const INSTANCE_TYPE = "standard-4" as const;
// The probe's cells are its own tenant's in browsish's cladefs bucket, apart from the profiles'.
const PROBE_TENANT = { BROWSISH_VOLUME_TENANT: "2" };

type Env = ProfileVolumeEnv & {
  PROBE: DurableObjectNamespace<CladefsProbe>;
  PROBE_TOKEN: string;
};

/**
 * Runs checks in fresh hosted containers:
 * - `environment`: what the container offers cladefs (cladefs-probe: kernel, O_DIRECT, FUSE,
 *   loop + XFS, cladefsd's boot checks);
 * - `roundtrip`: browsish's profile volume across two containers, through browsish-volume and
 *   profile_volume.ts as browsish runs them: the first creates the cell, writes a file and
 *   detaches; the second takes the cell with a greater token, reads the file back, and deletes it.
 * - `runtimeImport` / `runtimeBoot`: browsish's runtime booted from a cladefs version instead of
 *   the container image (runtime-spike.sh): import a rootfs tarball once, then time fresh
 *   containers forking it, mounting it and starting Chrome from it.
 */
export class CladefsProbe extends DurableObject<Env> {
  private log: string[] = [];

  async environment(): Promise<string> {
    this.log = [];
    await this.withContainer({}, async (container) => {
      const { stdout, stderr, code } = await this.exec(container, ["/usr/local/bin/cladefs-probe"]);
      this.log.push(stdout, `--- stderr ---\n${stderr}`, `--- exit ${code} ---`);
    });
    return this.log.join("\n");
  }

  async roundtrip(): Promise<string> {
    this.log = [];
    const marker = crypto.randomUUID();

    // A cell an interrupted run left (recorded as soon as it was made): delete it first.
    const leftover = await this.ctx.storage.get<string>("cell");
    if (leftover) {
      const env = await this.bootEnv();
      await this.withContainer(env, async (container) => {
        await new ProfileVolume(container, env).delete(leftover);
      });
      await this.ctx.storage.delete("cell");
      this.note(`deleted ${leftover}, left by an earlier run`);
    }

    const firstEnv = await this.bootEnv();
    let cell = "";
    await this.withContainer(firstEnv, async (container) => {
      const volume = new ProfileVolume(container, firstEnv);
      cell = await volume.create();
      await this.ctx.storage.put("cell", cell);
      await volume.attach(cell, true);
      this.note(`A (token ${firstEnv.CLADEFSD_TOKEN}): created, formatted and attached ${cell}`);
      await this.sh(container, `printf '%s' '${marker}' > /data/profile/marker && ls -la /data/profile`);
      await this.sh(container, "df -h /data && grep -E ' /data | fuse' /proc/mounts");
      const t0 = Date.now();
      await volume.sync();
      this.note(`A: sync took ${Date.now() - t0} ms`);
      await this.sh(container, `printf more >> /data/profile/marker`);
      const t1 = Date.now();
      await volume.detach();
      this.note(`A: detach took ${Date.now() - t1} ms; attached now: ${await volume.attached()}`);
    });

    const secondEnv = await this.bootEnv();
    await this.withContainer(secondEnv, async (container) => {
      const volume = new ProfileVolume(container, secondEnv);
      const t0 = Date.now();
      await volume.attach(cell, false);
      this.note(`B (token ${secondEnv.CLADEFSD_TOKEN}): took and attached ${cell} in ${Date.now() - t0} ms`);
      const got = (await this.sh(container, "cat /data/profile/marker")).trim();
      const want = `${marker}more`;
      if (got !== want) {
        throw new Error(`marker read back as ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
      }
      this.note("PASS marker read back on the second container");
      await volume.delete(cell);
      await this.ctx.storage.delete("cell");
      this.note(`B: deleted ${cell}`);
    });

    // A delete whose answer was lost is retried: deleting the cell again must succeed.
    const thirdEnv = await this.bootEnv();
    await this.withContainer(thirdEnv, async (container) => {
      await new ProfileVolume(container, thirdEnv).delete(cell);
      this.note(`PASS deleting ${cell} again counts as deleted`);
    });
    return this.log.join("\n");
  }

  async runtimeImport(url: string, capacity: number): Promise<string> {
    this.log = [];
    const env = await this.bootEnv();
    await this.withContainer(env, async (container) => {
      const out = await this.run(container, ["/usr/local/bin/runtime-spike", "import", url, String(capacity)], env);
      const made = /^made (\S+) (\S+)$/m.exec(out);
      if (!made) throw new Error("import printed no cell");
      await this.ctx.storage.put("runtime", { cell: made[1], version: made[2] });
    });
    return this.log.join("\n");
  }

  /** With `withLog`, the output ends with cladefsd's whole (debug) log. */
  async runtimeBoot(prefetch: string | null, withLog: boolean): Promise<string> {
    this.log = [];
    const runtime = await this.ctx.storage.get<{ cell: string; version: string }>("runtime");
    if (!runtime) throw new Error("no runtime imported: GET /runtime/import first");
    const env = { ...(await this.bootEnv()), ...(withLog ? { RUNTIME_SPIKE_LOG: "1" } : {}) };
    await this.withContainer(env, async (container) => {
      const args = ["/usr/local/bin/runtime-spike", "boot", runtime.cell, runtime.version];
      await this.run(container, prefetch ? [...args, prefetch] : args, env);
    });
    return this.log.join("\n");
  }

  /** Time from starting a container of the named image until its shell answers. */
  async timeStart(image: string): Promise<string> {
    this.log = [];
    await this.withContainer({}, async () => {}, image);
    return this.log.join("\n");
  }

  /** The bucket's environment for a new container, at a token greater than every earlier one's. */
  private async bootEnv(): Promise<Record<string, string>> {
    const token = Number((await this.ctx.storage.get<number>("token")) ?? 0) + 1;
    await this.ctx.storage.put("token", token);
    return { ...profileVolumeBootEnv(this.env, token), ...PROBE_TENANT };
  }

  private async run(container: Container, argv: string[], env: Record<string, string>): Promise<string> {
    const t0 = Date.now();
    const { stdout, stderr, code } = await this.exec(container, argv, env);
    this.note(`$ ${argv.join(" ")} (${Date.now() - t0} ms)\n${stdout}${stderr ? `stderr: ${stderr}` : ""}`);
    if (code !== 0) throw new Error(`exit ${code}: ${argv.join(" ")}`);
    return stdout;
  }

  private note(line: string): void {
    this.log.push(line);
  }

  private async sh(container: Container, script: string): Promise<string> {
    const { stdout, stderr, code } = await this.exec(container, ["sh", "-c", script]);
    this.note(`$ ${script}\n${stdout}${stderr ? `stderr: ${stderr}` : ""}`);
    if (code !== 0) throw new Error(`exit ${code}: ${script}`);
    return stdout;
  }

  private async exec(container: Container, argv: string[], env?: Record<string, string>) {
    // exec doesn't inherit the start's environment: commands that need it get it here.
    const proc = await container.exec(argv, { ...(env ? { env } : {}), stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exitCode,
    ]);
    return { stdout, stderr, code };
  }

  private async withContainer(
    env: Record<string, string>,
    body: (container: Container) => Promise<void>,
    imageName = "probe",
  ): Promise<void> {
    const container = this.ctx.container;
    if (!container) throw new Error("no container binding");
    if (container.running) await container.destroy();
    const image = container.images?.[imageName];
    if (!image) throw new Error(`named container image "${imageName}" is not configured`);
    container.start({ image, instance: INSTANCE_TYPE, enableInternet: true, env });
    // monitor() settles when the container stops: its error says why a start failed.
    let exited: string | null = null;
    container.monitor().then(
      () => (exited = "container exited"),
      (err) => (exited = `container failed: ${String(err)}`),
    );
    try {
      const t0 = Date.now();
      await this.waitForShell(container, () => exited);
      this.note(`container shell ready ${Date.now() - t0} ms after start`);
      await body(container);
    } catch (err) {
      const log = await this.exec(container, ["sh", "-c", "tail -n 60 /run/cladefs/cladefsd.log"]).catch(() => null);
      if (log) this.note(`--- cladefsd.log ---\n${log.stdout}`);
      throw err;
    } finally {
      await container.destroy().catch(() => {});
    }
  }

  private async waitForShell(container: Container, exited: () => string | null): Promise<void> {
    const deadline = Date.now() + 120_000;
    let last: unknown;
    while (Date.now() < deadline) {
      const why = exited();
      if (why) throw new Error(why);
      try {
        const proc = await container.exec(["true"]);
        if ((await proc.exitCode) === 0) return;
      } catch (err) {
        last = err;
      }
      await scheduler.wait(500);
    }
    throw new Error(`container shell not ready: ${String(last)}`);
  }

  /** The log so far, for a failed run. */
  async lastLog(): Promise<string> {
    return this.log.join("\n");
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const auth = request.headers.get("authorization");
    if (!env.PROBE_TOKEN || auth !== `Bearer ${env.PROBE_TOKEN}`) {
      return new Response("unauthorized\n", { status: 401 });
    }
    const stub = env.PROBE.getByName("probe");
    const path = new URL(request.url).pathname;
    if (path === "/start") {
      // Each start on a Durable Object of its own, so that each is a placement of its own.
      const params = new URL(request.url).searchParams;
      const image = params.get("image") ?? "tiny";
      const n = Math.min(Number(params.get("n") ?? 3), 10);
      const runs = await Promise.all(
        Array.from({ length: n }, async (_, i) => {
          const name = `start-${image}-${Date.now()}-${i}`;
          try {
            return `${name}: ${await env.PROBE.getByName(name).timeStart(image)}`;
          } catch (err) {
            return `${name}: failed: ${String(err)}`;
          }
        }),
      );
      return new Response(`${runs.join("\n")}\n`, { headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    try {
      const params = new URL(request.url).searchParams;
      const out =
        path === "/roundtrip"
          ? await stub.roundtrip()
          : path === "/runtime/import"
            ? await stub.runtimeImport(params.get("url") ?? "", Number(params.get("capacity") ?? 4 * 2 ** 30))
            : path === "/runtime/boot"
              ? await stub.runtimeBoot(params.get("prefetch"), params.get("log") === "1")
              : await stub.environment();
      return new Response(`${out}\n`, { headers: { "content-type": "text/plain; charset=utf-8" } });
    } catch (err) {
      const msg = err instanceof Error ? (err.stack ?? err.message) : String(err);
      return new Response(`${await stub.lastLog()}\nprobe failed: ${msg}\n`, { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;
