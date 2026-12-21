/**
 * Chrome Native Messaging stdio host (`loopin local native-host`).
 * Chrome spawns this process automatically when the extension calls
 * `chrome.runtime.sendNativeMessage("com.semistrict.loopin", ...)` or `connectNative(...)`.
 *
 * Protocol: 4-byte unsigned little-endian length prefix followed by UTF-8 JSON.
 */
import { LocalBridgeInitRequestSchema } from "@loopin/protocol";
import type { ConfigStore } from "./config";
import { registerTrustedLocalBrowser } from "./local-state";

function writeNativeMessage(message: unknown): void {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(body.length, 0);
  process.stdout.write(Buffer.concat([header, body]));
}

export async function runNativeMessagingHost(
  store: ConfigStore,
  options: { configDir?: string } = {},
): Promise<void> {
  let buffer: Buffer = Buffer.alloc(0);

  const handleMessage = async (raw: unknown): Promise<void> => {
    if (!raw || typeof raw !== "object") {
      writeNativeMessage({ ok: false, error: "Invalid native host message" });
      return;
    }
    const msg = raw as { type?: unknown; request?: unknown };
    if (msg.type === "ensure_relay") {
      const parsed = LocalBridgeInitRequestSchema.safeParse(msg.request);
      if (!parsed.success) {
        writeNativeMessage({
          ok: false,
          error: parsed.error.issues[0]?.message ?? "Invalid ensure_relay request",
        });
        return;
      }
      try {
        const data = await registerTrustedLocalBrowser(store, parsed.data, {
          configDir: options.configDir,
        });
        writeNativeMessage({ ok: true, data });
      } catch (err) {
        writeNativeMessage({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }
    writeNativeMessage({ ok: false, error: `Unknown native host message type: ${String(msg.type)}` });
  };

  let chain: Promise<void> = Promise.resolve();
  await new Promise<void>((resolve) => {
    process.stdin.on("data", (chunk: Buffer) => {
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4) {
        const len = buffer.readUInt32LE(0);
        if (len === 0 || len > 1024 * 1024) {
          buffer = Buffer.alloc(0);
          writeNativeMessage({ ok: false, error: "Invalid native message length" });
          return;
        }
        if (buffer.length < 4 + len) return;
        const jsonText = buffer.subarray(4, 4 + len).toString("utf8");
        buffer = buffer.subarray(4 + len);
        let parsed: unknown;
        try {
          parsed = JSON.parse(jsonText);
        } catch {
          writeNativeMessage({ ok: false, error: "Invalid JSON payload" });
          continue;
        }
        chain = chain.then(() => handleMessage(parsed));
      }
    });
    process.stdin.on("end", () => {
      void chain.finally(resolve);
    });
    process.stdin.resume();
  });
}
