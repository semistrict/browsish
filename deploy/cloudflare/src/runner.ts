import type { ContainerExecRunner } from "@browsish/control-plane/profile_volume";

interface RunnerCheck {
  instanceId: string;
  automation?: { sha256: string; expiresAt: number };
}

interface CommonConfig {
  check?: RunnerCheck;
  origin: string;
  token: string;
  instances: string[] | "*";
}

type Config = CommonConfig & (
  | { backend?: "direct" }
  | { backend: "hotbed"; image: string }
);

type Control = "start" | "stop" | "renew" | "exec";
const PORTS = [4747, 4748, 4749];
// The browser DO renews at least every two minutes while the VM is running.
const LEASE_SECONDS = 300;
export const RUNNER_SIZE = { vcpu: 2, memoryMib: 4096, diskMb: 20480 } as const;

export function runnerConfig(raw: string | undefined): Config | null {
  if (!raw) return null;
  try {
    const { origin, token, instances, backend, image, check } = JSON.parse(raw);
    const url = new URL(origin);
    if (
      url.protocol === "https:" && origin === url.origin &&
      typeof token === "string" && /^[a-f0-9]{64}$/.test(token) &&
      (instances === "*" || (Array.isArray(instances) && instances.every(id => typeof id === "string")))
    ) {
      const common: CommonConfig = { origin, token, instances };
      if (check !== undefined) {
        // A deployment check can never target a user's browser or a system DO.
        const { instanceId, automation } = check;
        if (typeof instanceId !== "string" || !/^check-[a-f0-9]{24}$/.test(instanceId) ||
            (instances !== "*" && !instances.includes(instanceId))) throw new Error();
        common.check = { instanceId };
        if (automation !== undefined) {
          const { sha256, expiresAt } = automation;
          if (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256) ||
              !Number.isSafeInteger(expiresAt) || expiresAt <= 0) throw new Error();
          common.check.automation = { sha256, expiresAt };
        }
      }
      if ((backend === undefined || backend === "direct") && image === undefined) return common;
      if (backend === "hotbed" && typeof image === "string" && image.trim() && image === image.trim()) {
        return { ...common, backend, image };
      }
    }
  } catch {}
  // Never include the secret (including JSON parser diagnostics) in a log.
  throw new Error("Invalid BROWSISH_RUNNER secret");
}

export function selected(config: Config | null, id: string | null): boolean {
  return !!config && !!id && !id.startsWith("~") &&
    (config.instances === "*" || config.instances.includes(id));
}

/** Operators get a normal short link to the same disposable profile as the admin page.
 * The optional deployment credential is independent of the VM service key. */
export async function runnerCheck(
  request: Request,
  config: Config | null,
  isAdmin: boolean,
  mint: (instanceId: string) => Promise<string>,
): Promise<Response> {
  const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };
  const check = config?.check;
  if (!check) return new Response(null, { status: 404, headers });
  if (request.method === "GET" && isAdmin) {
    const location = await mint(check.instanceId);
    return new Response(null, { status: 302, headers: { ...headers, Location: location } });
  }
  const key = request.headers.get("Authorization")?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
  const grant = check.automation;
  if (request.method === "POST" && key && grant && Date.now() < grant.expiresAt) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
    const hex = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
    if (hex === grant.sha256) return Response.json({ url: await mint(check.instanceId) }, { headers });
  }
  return new Response(null, { status: 403, headers });
}

export class Runner implements ContainerExecRunner {
  readonly images: Record<string, string>;
  private readonly config: Config;
  private readonly persist: (id: string | null) => void;
  private boot: string | null;

  constructor(config: Config, images: Record<string, string>, boot: string | null, persist: (id: string | null) => void) {
    this.config = config;
    this.images = images;
    this.boot = boot;
    this.persist = persist;
  }

  private setBoot(id: string | null) {
    this.persist(id);
    this.boot = id;
  }

  get running() { return this.boot !== null; }
  get backend() { return this.config.backend === "hotbed" ? "hotbed" : "self-hosted"; }

  private async send(op: Control | number, request: Request): Promise<Response> {
    const id = this.boot;
    if (!id) throw new Error("Runner has no active VM");
    const url = new URL(this.config.origin);
    const target = new URL(request.url);
    const headers = new Headers(request.headers);
    for (const name of ["host", "x-runner-key", "x-runner-id", "x-runner-op", "x-sandbox-key"]) {
      headers.delete(name);
    }

    // Only the DO chooses a control operation. A viewer URL always stays
    // beneath a declared guest port, even for a path starting with "//".
    const fleet = this.config.backend === "hotbed";
    if (fleet) {
      if (!/^[0-9a-f]{32}$/.test(id)) throw new Error("Invalid Hotbed sandbox ID");
      const base = `/v1/sandboxes/${id}`;
      if (typeof op === "number") {
        const prefix = `${base}/ports/${op}`;
        url.pathname = prefix + target.pathname;
        // Check the URL after the setter has normalized the complete path.
        if (!url.pathname.startsWith(prefix + "/")) {
          return new Response("Invalid guest path", { status: 400 });
        }
      } else {
        url.pathname = `${base}/${op === "start" ? "create" : op}`;
      }
      headers.set("X-Sandbox-Key", this.config.token);
    } else {
      url.pathname = target.pathname;
      headers.set("X-Runner-Key", this.config.token);
      headers.set("X-Runner-Id", id);
      headers.set("X-Runner-Op", String(op));
    }
    url.search = target.search;
    const res = await fetch(url, {
      method: request.method, headers, body: request.body, signal: request.signal,
      redirect: "manual", cache: "no-store",
    });
    const stateHeader = fleet ? "X-Sandbox-State" : "X-Runner-State";
    if (res.status === 410 && res.headers.get(stateHeader) === "gone" && id === this.boot) {
      this.setBoot(null);
    }
    return res;
  }

  private async control(op: Control, payload?: unknown): Promise<Response> {
    const id = this.boot;
    const res = await this.send(op, new Request("https://runner/", {
      method: "POST",
      headers: payload === undefined ? {} : { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(op === "renew" ? 5000 : 100_000),
    }));
    if (op === "renew" && !this.running) return res;
    const ack = this.config.backend === "hotbed" && (op === "start" || op === "renew");
    if (res.status !== (op === "exec" || ack ? 200 : 204)) {
      await res.body?.cancel();
      throw new Error(`Runner ${op} failed (HTTP ${res.status})`);
    }
    if (ack) {
      const reply = await res.json<{ id: string; expiresAt: number }>();
      if (reply.id !== id || !Number.isFinite(reply.expiresAt) || reply.expiresAt <= Date.now()) {
        throw new Error("Hotbed returned an invalid sandbox lease");
      }
    }
    return res;
  }

  async start(options: ContainerStartupOptions): Promise<void> {
    if (this.boot) throw new Error("Runner already has a VM");
    if (!this.images.boot || options.image !== this.images.boot) {
      throw new Error("Runner requires a published cladefs runtime");
    }
    // Remember the placement before sending anything. If the response is
    // lost, cleanup and recovery still address this exact boot.
    this.setBoot(crypto.randomUUID().replaceAll("-", ""));
    const guest = {
      env: { ...options.env, BROWSISH_MICROVM: "1" },
      maintenance: !!options.entrypoint,
    };
    await this.control("start", this.config.backend === "hotbed" ? {
      ...guest,
      image: this.config.image,
      vcpus: RUNNER_SIZE.vcpu,
      memoryMiB: RUNNER_SIZE.memoryMib,
      network: "public",
      ports: PORTS,
      leaseSeconds: LEASE_SECONDS,
    } : guest);
  }

  async destroy(): Promise<void> {
    if (!this.boot) return;
    await this.control("stop");
    this.setBoot(null);
  }

  async setInactivityTimeout(_durationMs?: number): Promise<void> {
    if (this.boot) {
      await this.control("renew", this.config.backend === "hotbed" ? { leaseSeconds: LEASE_SECONDS } : undefined);
    }
  }

  getTcpPort(port: number): Pick<Fetcher, "fetch"> {
    if (!PORTS.includes(port)) throw new Error("Unexpected browser port");
    return { fetch: (input, init) => this.send(port, new Request(input, init)) };
  }

  async run(args: string[], env?: Record<string, string>, stdin?: string) {
    const res = await this.control("exec", { args, env, stdin });
    return await res.json<{ exitCode: number; stdout: string; stderr: string }>();
  }

  async exec(args: string[], options?: { env?: Record<string, string> }) {
    const { stdout, stderr, exitCode } = await this.run(args, options?.env);
    return {
      stdout: new Response(stdout).body, stderr: new Response(stderr).body,
      exitCode: Promise.resolve(exitCode),
    };
  }
}
