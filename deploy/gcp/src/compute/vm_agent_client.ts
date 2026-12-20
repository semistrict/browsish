// HTTP client for `browsish-vm-agent` running on each GCE browser VM (TCP 4751).
// Implements @browsish/control-plane's ContainerExecRunner so ProfileVolume and browsish-ctl
// run identically against GCE VMs as against Cloudflare Containers.

import type {
  ContainerExecProcess,
  ContainerExecRunner,
} from "@browsish/control-plane/profile_volume";

export interface VmAgentHealth {
  ok: boolean;
  state: "idle" | "assigning" | "assigned" | "stopping";
  instanceId: string | null;
  imageRef: string | null;
  assignedAt: number | null;
  containerRunning: boolean;
  uptimeSec: number;
}

export interface VmAgentExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface VmAgentStopResult {
  ok: boolean;
  usedBytes: number | null;
  error?: string;
}

function stringStream(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.byteLength > 0) controller.enqueue(bytes);
      controller.close();
    },
  });
}

export class VmAgentClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchFn: typeof fetch;

  constructor(host: string, port: number, token: string, fetchFn: typeof fetch = fetch) {
    this.baseUrl = `http://${host}:${port}`;
    this.token = token;
    this.fetchFn = fetchFn;
  }

  private headers(): Record<string, string> {
    return {
      "Content-Type": "application/json",
      ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
    };
  }

  async health(timeoutMs = 3_000): Promise<VmAgentHealth> {
    const res = await this.fetchFn(`${this.baseUrl}/agent/health`, {
      method: "GET",
      headers: this.headers(),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`VM agent /agent/health failed (${res.status})`);
    }
    return (await res.json()) as VmAgentHealth;
  }

  async assign(params: {
    instanceId: string;
    imageRef?: string;
    env: Record<string, string>;
    waitForHealthzMs?: number;
  }): Promise<{ ok: boolean; instanceId: string; imageRef: string; containerId?: string }> {
    const res = await this.fetchFn(`${this.baseUrl}/agent/assign`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(Math.max(90_000, (params.waitForHealthzMs ?? 0) + 30_000)),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      throw new Error(
        `VM agent /agent/assign failed (${res.status}): ${String(data.error ?? "unknown error")}`,
      );
    }
    return data as { ok: boolean; instanceId: string; imageRef: string; containerId?: string };
  }

  async execCommand(
    cmd: string[],
    options?: { env?: Record<string, string>; timeoutMs?: number },
  ): Promise<VmAgentExecResult> {
    const timeoutMs = options?.timeoutMs ?? 120_000;
    const res = await this.fetchFn(`${this.baseUrl}/agent/exec`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        cmd,
        ...(options?.env ? { env: options.env } : {}),
        timeoutMs,
      }),
      signal: AbortSignal.timeout(timeoutMs + 10_000),
    });
    const data = (await res.json().catch(() => ({}))) as Partial<VmAgentExecResult> & {
      error?: string;
    };
    if (!res.ok) {
      throw new Error(
        `VM agent /agent/exec failed (${res.status}): ${data.error ?? "unknown error"}`,
      );
    }
    return {
      exitCode: typeof data.exitCode === "number" ? data.exitCode : 1,
      stdout: typeof data.stdout === "string" ? data.stdout : "",
      stderr: typeof data.stderr === "string" ? data.stderr : "",
    };
  }

  async stop(options?: { quiesce?: boolean; detachVolume?: boolean }): Promise<VmAgentStopResult> {
    const res = await this.fetchFn(`${this.baseUrl}/agent/stop`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        quiesce: options?.quiesce ?? true,
        detachVolume: options?.detachVolume ?? true,
      }),
      signal: AbortSignal.timeout(150_000),
    });
    const data = (await res.json().catch(() => ({}))) as Partial<VmAgentStopResult>;
    return {
      ok: Boolean(data.ok) && res.ok,
      usedBytes: typeof data.usedBytes === "number" ? data.usedBytes : null,
      ...(data.error ? { error: data.error } : {}),
    };
  }

  /** Adapts this HTTP VM agent into @browsish/control-plane's ContainerExecRunner. */
  asExecRunner(): ContainerExecRunner {
    return {
      exec: async (args, opts): Promise<ContainerExecProcess> => {
        const result = await this.execCommand(args, { env: opts?.env });
        return {
          stdout: opts?.stdout === "ignore" ? null : stringStream(result.stdout),
          stderr: opts?.stderr === "ignore" ? null : stringStream(result.stderr),
          exitCode: Promise.resolve(result.exitCode),
        };
      },
    };
  }
}
