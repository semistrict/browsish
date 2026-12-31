import type { ContainerExecRunner } from "@browsish/control-plane/profile_volume";

interface Config {
  origin: string;
  token: string;
  instances: string[] | "*";
}

export function runnerConfig(raw: string | undefined): Config | null {
  if (!raw) return null;
  try {
    const { origin, token, instances } = JSON.parse(raw);
    const url = new URL(origin);
    if (
      url.protocol === "https:" && origin === url.origin &&
      typeof token === "string" && /^[a-f0-9]{64}$/.test(token) &&
      (instances === "*" || (Array.isArray(instances) && instances.every(id => typeof id === "string")))
    ) return { origin, token, instances };
  } catch {}
  // Never include the secret (including JSON parser diagnostics) in a log.
  throw new Error("Invalid BROWSISH_RUNNER secret");
}

export function selected(config: Config | null, id: string | null): boolean {
  return !!config && !!id && !id.startsWith("~") &&
    (config.instances === "*" || config.instances.includes(id));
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

  private async send(op: string, request: Request): Promise<Response> {
    const id = this.boot;
    if (!id) throw new Error("Runner has no active VM");
    const url = new URL(this.config.origin);
    const target = new URL(request.url);
    url.pathname = target.pathname;
    url.search = target.search;
    const headers = new Headers(request.headers);
    headers.delete("host");
    headers.set("X-Runner-Key", this.config.token);
    headers.set("X-Runner-Id", id);
    headers.set("X-Runner-Op", op);
    // An absolute path from the viewer must never choose the destination or
    // carry our credentials along on a redirect.
    const res = await fetch(url, {
      method: request.method, headers, body: request.body, signal: request.signal,
      redirect: "manual", cache: "no-store",
    });
    if (res.status === 410 && res.headers.get("X-Runner-State") === "gone" && id === this.boot) {
      this.setBoot(null);
    }
    return res;
  }

  private async control(op: string, payload?: unknown): Promise<Response> {
    const res = await this.send(op, new Request("https://runner/", {
      method: "POST", body: JSON.stringify(payload), signal: AbortSignal.timeout(op === "renew" ? 5000 : 100_000),
    }));
    if (op === "renew" && !this.running) return res;
    if (res.status !== (op === "exec" ? 200 : 204)) {
      await res.body?.cancel();
      throw new Error(`Runner ${op} failed (HTTP ${res.status})`);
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
    await this.control("start", { env: options.env, maintenance: !!options.entrypoint });
  }

  async destroy(): Promise<void> {
    if (!this.boot) return;
    await this.control("stop");
    this.setBoot(null);
  }

  async setInactivityTimeout(_durationMs?: number): Promise<void> {
    if (this.boot) await this.control("renew");
  }

  getTcpPort(port: number): Pick<Fetcher, "fetch"> {
    return { fetch: (input, init) => this.send(String(port), new Request(input, init)) };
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
