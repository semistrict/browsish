// The page's recent warnings and errors, kept for problem reports: console.warn/error calls,
// uncaught errors and unhandled rejections, and render worker failures.

export interface DiagnosticEntry {
  /** Epoch ms. */
  at: number;
  level: "warn" | "error";
  message: string;
}

const MAX_ENTRIES = 200;
const MAX_MESSAGE_CHARS = 2_000;

function describe(value: unknown): string {
  if (value instanceof Error) return value.stack ?? `${value.name}: ${value.message}`;
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
  } catch {
    return String(value);
  }
}

export class DiagnosticsLog {
  private entries: DiagnosticEntry[] = [];

  add(level: DiagnosticEntry["level"], ...parts: unknown[]): void {
    const message = parts.map(describe).join(" ").slice(0, MAX_MESSAGE_CHARS);
    this.entries.push({ at: Date.now(), level, message });
    if (this.entries.length > MAX_ENTRIES) this.entries.splice(0, this.entries.length - MAX_ENTRIES);
  }

  recent(): DiagnosticEntry[] {
    return [...this.entries];
  }

  /** Starts collecting from `console` and the window's error events. */
  install(target: Window = window): void {
    for (const level of ["warn", "error"] as const) {
      const original = console[level].bind(console);
      console[level] = (...args: unknown[]) => {
        this.add(level, ...args);
        original(...args);
      };
    }
    target.addEventListener("error", (ev) => {
      this.add("error", ev.error ?? `${ev.message} (${ev.filename}:${ev.lineno}:${ev.colno})`);
    });
    target.addEventListener("unhandledrejection", (ev) => {
      this.add("error", "Unhandled rejection:", ev.reason);
    });
  }
}

/** The page's log. */
export const diagnostics = new DiagnosticsLog();
