/* tslint:disable */
/* eslint-disable */

export class WasmTailnet {
    free(): void;
    [Symbol.dispose](): void;
    can_route_host(host: string): boolean;
    cancel_request(id: number): void;
    desired_derp_json(): string;
    export_keys_json(): string;
    feed_control(data: Uint8Array | number[]): void;
    feed_derp(data: Uint8Array | number[], now_ms: number): void;
    is_tailnet_ready(): boolean;
    is_tunnel_ready(): boolean;
    constructor(config_json: string);
    poll_completed_meta_json(): string;
    set_exit_node(exit_node: string): void;
    start_control(authority: string): void;
    start_derp(region_id: number, host: string, port: number, now_ms: number): void;
    start_request(req_json: string, body: Uint8Array | number[], now_ms: number): number;
    status_json(): string;
    take_completed_body(id: number): Uint8Array;
    take_control_output(): Uint8Array;
    take_derp_output(): Uint8Array;
    tick(now_ms: number): void;
}

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __getrandom_custom: (a: number, b: number) => number;
    readonly __wbg_wasmtailnet_free: (a: number, b: number) => void;
    readonly wasmtailnet_can_route_host: (a: number, b: number, c: number) => number;
    readonly wasmtailnet_cancel_request: (a: number, b: number) => void;
    readonly wasmtailnet_desired_derp_json: (a: number, b: number) => void;
    readonly wasmtailnet_export_keys_json: (a: number, b: number) => void;
    readonly wasmtailnet_feed_control: (a: number, b: number, c: number, d: number) => void;
    readonly wasmtailnet_feed_derp: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly wasmtailnet_is_tailnet_ready: (a: number) => number;
    readonly wasmtailnet_is_tunnel_ready: (a: number) => number;
    readonly wasmtailnet_new: (a: number, b: number, c: number) => void;
    readonly wasmtailnet_poll_completed_meta_json: (a: number, b: number) => void;
    readonly wasmtailnet_set_exit_node: (a: number, b: number, c: number) => void;
    readonly wasmtailnet_start_control: (a: number, b: number, c: number) => void;
    readonly wasmtailnet_start_derp: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly wasmtailnet_start_request: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
    readonly wasmtailnet_status_json: (a: number, b: number) => void;
    readonly wasmtailnet_take_completed_body: (a: number, b: number, c: number) => void;
    readonly wasmtailnet_take_control_output: (a: number, b: number) => void;
    readonly wasmtailnet_take_derp_output: (a: number, b: number) => void;
    readonly wasmtailnet_tick: (a: number, b: number) => void;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_export: (a: number, b: number) => number;
    readonly __wbindgen_export2: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_export3: (a: number, b: number, c: number) => void;
    readonly __wbindgen_add_to_stack_pointer: (a: number) => number;
    readonly __wbindgen_export4: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
