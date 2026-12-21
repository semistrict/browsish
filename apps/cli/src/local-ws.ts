/**
 * Minimal, zero-dependency RFC 6455 WebSocket server connection wrapper for the local loopback relay.
 * Uses only Node built-ins (`node:crypto`, `node:http`, `node:net`) so it bundles cleanly into both
 * the npm CLI (`dist/cli.js`) and the standalone SEA binary (`Loopin.app/Contents/Helpers/loopin`).
 */
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_FRAME_BYTES = 64 * 1024 * 1024; // 64 MiB cap (ample for full-page screenshots)

const OPCODE_CONT = 0x0;
const OPCODE_TEXT = 0x1;
const OPCODE_BINARY = 0x2;
const OPCODE_CLOSE = 0x8;
const OPCODE_PING = 0x9;
const OPCODE_PONG = 0xa;

function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let headerLen = 2;
  if (len >= 126 && len < 65536) headerLen = 4;
  else if (len >= 65536) headerLen = 10;

  const frame = Buffer.allocUnsafe(headerLen + len);
  frame[0] = 0x80 | (opcode & 0x0f); // FIN = 1, RSV = 0

  if (len < 126) {
    frame[1] = len;
  } else if (len < 65536) {
    frame[1] = 126;
    frame.writeUInt16BE(len, 2);
  } else {
    frame[1] = 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
  }
  payload.copy(frame, headerLen);
  return frame;
}

export class LocalWebSocket extends EventEmitter {
  private readonly socket: Duplex;
  private buffer: Buffer = Buffer.alloc(0);
  private fragmentedOpcode: number | null = null;
  private fragmentedChunks: Buffer[] = [];
  private fragmentedBytes = 0;
  private closed = false;

  constructor(socket: Duplex, head: Buffer) {
    super();
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    socket.on("close", () => this.finishClose(1006, ""));
    socket.on("error", (err) => {
      if (!this.closed) this.emit("error", err);
      this.finishClose(1006, "");
    });
    if (head.length > 0) {
      this.onData(head);
    }
  }

  get isOpen(): boolean {
    return !this.closed && !this.socket.destroyed && this.socket.writable;
  }

  sendText(text: string): void {
    if (!this.isOpen) {
      throw new Error("WebSocket is not open");
    }
    this.socket.write(encodeFrame(OPCODE_TEXT, Buffer.from(text, "utf8")));
  }

  close(code = 1000, reason = ""): void {
    if (this.closed) return;
    const reasonBuf = Buffer.from(reason, "utf8").subarray(0, 123);
    const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    try {
      if (!this.socket.destroyed && this.socket.writable) {
        this.socket.write(encodeFrame(OPCODE_CLOSE, payload));
      }
      this.socket.end();
    } catch {
      // ignore close write errors
    }
    this.finishClose(code, reason);
  }

  private finishClose(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.buffer = Buffer.alloc(0);
    this.fragmentedChunks = [];
    this.emit("close", code, reason);
  }

  private sendControl(opcode: number, payload: Buffer): void {
    if (!this.isOpen) return;
    try {
      this.socket.write(encodeFrame(opcode, payload));
    } catch {
      // ignore
    }
  }

  private onData(chunk: Buffer): void {
    if (this.closed) return;
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);

    while (this.buffer.length >= 2 && !this.closed) {
      const b0 = this.buffer[0]!;
      const b1 = this.buffer[1]!;
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (rsv !== 0) {
        this.close(1002, "Unsupported WebSocket RSV bits");
        return;
      }
      // RFC 6455: all client-to-server frames MUST be masked.
      if (!masked) {
        this.close(1002, "Client frames must be masked");
        return;
      }

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        const bigLen = this.buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_FRAME_BYTES)) {
          this.close(1009, "Message too large");
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_FRAME_BYTES) {
        this.close(1009, "Message too large");
        return;
      }

      const totalLen = offset + 4 + payloadLen;
      if (this.buffer.length < totalLen) return;

      const maskKey = this.buffer.subarray(offset, offset + 4);
      const maskedPayload = this.buffer.subarray(offset + 4, totalLen);
      const payload = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i++) {
        payload[i] = maskedPayload[i]! ^ maskKey[i & 3]!;
      }

      this.buffer = this.buffer.subarray(totalLen);

      if (opcode >= 0x8) {
        // Control frames cannot be fragmented and have payload <= 125 bytes.
        if (!fin || payloadLen > 125) {
          this.close(1002, "Invalid control frame");
          return;
        }
        if (opcode === OPCODE_PING) {
          this.sendControl(OPCODE_PONG, payload);
        } else if (opcode === OPCODE_CLOSE) {
          const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
          const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
          this.close(code, reason);
          return;
        }
        continue;
      }

      if (opcode === OPCODE_CONT) {
        if (this.fragmentedOpcode === null) {
          this.close(1002, "Unexpected continuation frame");
          return;
        }
        this.fragmentedBytes += payload.length;
        if (this.fragmentedBytes > MAX_FRAME_BYTES) {
          this.close(1009, "Message too large");
          return;
        }
        this.fragmentedChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(this.fragmentedChunks);
          const fullOpcode = this.fragmentedOpcode;
          this.fragmentedOpcode = null;
          this.fragmentedChunks = [];
          this.fragmentedBytes = 0;
          this.deliverMessage(fullOpcode, full);
        }
        continue;
      }

      if (opcode === OPCODE_TEXT || opcode === OPCODE_BINARY) {
        if (this.fragmentedOpcode !== null) {
          this.close(1002, "Interleaved data frame");
          return;
        }
        if (fin) {
          this.deliverMessage(opcode, payload);
        } else {
          this.fragmentedOpcode = opcode;
          this.fragmentedChunks = [payload];
          this.fragmentedBytes = payload.length;
        }
        continue;
      }

      this.close(1003, `Unsupported opcode ${opcode}`);
      return;
    }
  }

  private deliverMessage(opcode: number, payload: Buffer): void {
    if (opcode === OPCODE_TEXT) {
      this.emit("message", payload.toString("utf8"));
    } else {
      this.emit("message", payload);
    }
  }
}

export function rejectUpgrade(socket: Duplex, statusCode: number, statusText: string, body = statusText): void {
  const payload = `${body}\n`;
  try {
    socket.write(
      `HTTP/1.1 ${statusCode} ${statusText}\r\n` +
        `Content-Type: text/plain; charset=utf-8\r\n` +
        `Content-Length: ${Buffer.byteLength(payload)}\r\n` +
        `Connection: close\r\n\r\n` +
        payload,
    );
  } catch {
    // ignore
  }
  socket.destroy();
}

export function acceptWebSocketUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): LocalWebSocket | null {
  const upgrade = req.headers.upgrade?.toLowerCase();
  const key = req.headers["sec-websocket-key"];
  const version = req.headers["sec-websocket-version"];
  if (upgrade !== "websocket" || typeof key !== "string" || !key.trim() || version !== "13") {
    rejectUpgrade(socket, 400, "Bad Request", "Expected RFC 6455 WebSocket upgrade");
    return null;
  }

  const accept = createHash("sha1").update(key.trim() + WS_GUID).digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  return new LocalWebSocket(socket, head);
}
