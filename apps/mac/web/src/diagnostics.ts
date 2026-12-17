/**
 * Records what goes wrong in an internal page: uncaught errors, unhandled promise rejections and
 * `console.error` calls. Import it first in a page's entry module so it sees everything after.
 * Nobody reads the page's console in the app, so the self-check reports these.
 */
export interface DiagnosticEntry {
  kind: "error" | "unhandledrejection" | "console.error";
  message: string;
  at: number;
}

const entries: DiagnosticEntry[] = [];

const describe = (value: unknown): string =>
  value instanceof Error ? `${value.name}: ${value.message}` : typeof value === "string" ? value : JSON.stringify(value);

const record = (kind: DiagnosticEntry["kind"], message: string) => entries.push({ kind, message, at: Date.now() });

window.addEventListener("error", (event) => record("error", event.error ? describe(event.error) : event.message));
window.addEventListener("unhandledrejection", (event) => record("unhandledrejection", describe(event.reason)));

const consoleError = console.error.bind(console);
console.error = (...args: unknown[]) => {
  record("console.error", args.map(describe).join(" "));
  consoleError(...args);
};

/** Everything recorded since the page loaded, oldest first. */
export const diagnostics: readonly DiagnosticEntry[] = entries;
