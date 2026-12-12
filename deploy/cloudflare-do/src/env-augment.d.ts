import type { Tracer } from "@kitesurf/engine/embed";

declare global {
  interface Env {
    HOST_TRACER?: Tracer;
    FIXTURES?: Fetcher;
  }

  interface Uint8ArrayConstructor {
    fromBase64(value: string): Uint8Array<ArrayBuffer>;
  }

  interface Uint8Array {
    toBase64(): string;
  }
}

export {};
