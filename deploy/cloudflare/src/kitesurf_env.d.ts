// Type boundary for the stripped Kitesurf submodule embedded into deploy/cloudflare.
// Kitesurf typechecks its own packages under kitesurf/; Vite bundles the real runtime
// implementation from ../../kitesurf/packages/ via vite.config.ts.

declare module "@kitesurf/engine/embed" {
  import type { WorkerEntrypoint } from "cloudflare:workers";

  export class SandboxOutbound extends WorkerEntrypoint {}
  export class PageIsolateHost extends WorkerEntrypoint {}
  export class DeniedOutbound extends WorkerEntrypoint {}
  export class PageScriptTail extends WorkerEntrypoint {}
  export class SpanSink extends WorkerEntrypoint {}

  export const DEFAULT_FONT_PROFILE: string;

  export interface SessionContext {
    waitUntil(p: Promise<unknown>): void;
    passThroughOnException(): void;
    exports: unknown;
    props: unknown;
  }

  export interface ConnectionParams {
    maxSessionMs: number;
    idleMs: number;
  }

  export interface PageScriptStub {
    readonly __pageScriptBrand?: never;
  }

  export interface TargetState {
    targetId: string;
    url: string;
    title: string;
    viewportWidth: number;
    viewportHeight: number;
    deviceScaleFactor: number;
    sessions: Set<string>;
    pageScript: PageScriptStub | null;
    frameId?: string;
    navigationHistory: Array<{ id: number; url: string; title: string }>;
    navigationHistoryIndex: number;
  }

  export interface CdpEvent {
    method: string;
    params?: Record<string, unknown>;
    sessionId?: string;
  }

  export interface BrowserState {
    targets: Map<string, TargetState>;
    fontProfile: string;
    onPaintDirty?: (targetId: string) => void;
  }

  export interface CdpRequest {
    id: number;
    method: string;
    params?: Record<string, unknown>;
    sessionId?: string;
  }

  export type CdpResponse =
    | { id: number; result: unknown; sessionId?: string }
    | { id: number; error: { code: number; message: string }; sessionId?: string };

  export interface DispatchCtx {
    browser: BrowserState;
    emit: (event: CdpEvent) => void;
  }

  export interface CdpClientState {
    connectionMode: "browser" | "page";
    autoAttach: boolean;
    flatten: boolean;
  }

  export interface ExternalOutbound {
    fetch(request: Request): Promise<Response>;
  }

  export interface BrowserSessionOptions {
    egress?: () => ExternalOutbound | undefined;
  }

  export class BrowserSession {
    readonly id: string;
    readonly browser: BrowserState;
    constructor(
      request: Request,
      env: unknown,
      ctx: SessionContext,
      params: ConnectionParams,
      opts?: BrowserSessionOptions,
    );
    makeCtx(
      client: CdpClientState,
      dispatchFn: (req: CdpRequest) => Promise<CdpResponse>,
    ): DispatchCtx;
  }

  export function parseConnectionParams(request: Request): ConnectionParams;
  export function clampViewport(width: number, height: number): { width: number; height: number };
  export function ensureBrowserTarget(ctx: DispatchCtx): void;
  export function createPageTarget(ctx: DispatchCtx, url: string): TargetState;
  export function closeTargetInternal(ctx: DispatchCtx, targetId: string): Promise<void>;
  export function dispatch(ctx: DispatchCtx, req: CdpRequest): Promise<CdpResponse>;
  export function getFontBytes(key: bigint, connectionId: string): Uint8Array | null;
  export function getImageBytes(key: bigint, connectionId: string): Uint8Array | null;
  export function inflateFontToSfnt(bytes: Uint8Array): Uint8Array | null;

  export interface QueryDomMap {
    awaitPendingResources: {
      req: { timeoutMs: number; scope?: { mode: "viewport" | "document" } };
      res: { ok?: boolean };
    };
    getPageState: {
      req: Record<string, never>;
      res: { title?: string; href?: string };
    };
    setViewport: {
      req: { width: number; height: number; mobile: boolean };
      res: { ok?: boolean };
    };
    getFontUrlData: {
      req: { url: string };
      res: { bytes?: Uint8Array };
    };
    recordBvsFrame: {
      req: {
        frameSeq: number;
        ackInputSeq: number;
        dpr: number;
        knownFontIds: Uint8Array;
        knownImageIds: Uint8Array;
      };
      res: { packet?: Uint8Array };
    };
    bvsCursorRegions: {
      req: Record<string, never>;
      res: { frame?: Uint8Array };
    };
    bvsAccessibilityTree: {
      req: { treeSeq: number };
      res: { frame?: Uint8Array };
    };
    setControlValueAsUser: {
      req: { nodeId: number; value: string };
      res: { ok?: boolean };
    };
    getRect: {
      req: { nodeId: number };
      res: { rect?: { x: number; y: number; width: number; height: number } | null };
    };
  }

  export function stubQueryDom<K extends keyof QueryDomMap>(
    ps: PageScriptStub,
    method: K,
    params: QueryDomMap[K]["req"],
  ): Promise<QueryDomMap[K]["res"]>;
}

declare module "*.wasm" {
  const mod: WebAssembly.Module;
  export default mod;
}
