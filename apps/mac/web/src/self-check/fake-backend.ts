/**
 * A stand-in for the loopin backend's WebSocket, installed in the agent page by the self-check so
 * the real agent core can be driven through its real WebSocket dispatch path without signing in.
 * It plays the server: answers the connection, dispatches commands and collects what the agent
 * sends back, validating every message against the protocol schema.
 */
import {
  ExtensionToServerMessageSchema,
  type ExtensionToServerMessage,
  type ServerToExtensionMessage,
  type HostedCommand,
} from "@loopin/protocol";
import { nextMatch } from "./checks";

type Sent = ExtensionToServerMessage;
type CommandTarget = {
  [K in HostedCommand["type"]]: Omit<Extract<HostedCommand, { type: K }>, "commandId">;
}[HostedCommand["type"]];
export type CommandAnswer = Extract<Sent, { type: "command:response" | "command:error" }>;

export class FakeBackend {
  /** Every message the agent sent, in order. */
  readonly received: Sent[] = [];
  /** Messages the agent sent that are not valid protocol messages. */
  readonly invalid: string[] = [];
  readonly urls: string[] = [];
  private socket: FakeSocket | null = null;
  private readonly listeners = new Set<(message: Sent) => void>();
  private nextCommandId = 1;

  constructor(private readonly browserPrefix: string) {}

  /** Replaces the page's `WebSocket`; every socket the agent opens connects to this backend. */
  install(target: { WebSocket: typeof WebSocket }): void {
    const backend = this;
    class Socket extends FakeSocket {
      constructor(url: string | URL) {
        super(String(url), backend);
      }
    }
    target.WebSocket = Socket as unknown as typeof WebSocket;
  }

  /** Subscribes to messages the agent sends. */
  onMessage(listener: (message: Sent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get connected(): boolean {
    return this.socket?.readyState === FakeSocket.OPEN;
  }

  /**
   * Sends a browser or tab command and resolves with the agent's `command:response` or `command:error`.
   * Rejects if none arrives within `deadlineMs` (the backend's own command timeout is 60s).
   */
  dispatch(
    target: CommandTarget,
    deadlineMs = 60_000,
  ): Promise<CommandAnswer> {
    const commandId = `self-check-${this.nextCommandId++}`;
    const answer = nextMatch(
      (listener: (message: Sent) => void) => this.onMessage(listener),
      (message) =>
        (message.type === "command:response" || message.type === "command:error") && message.commandId === commandId
          ? message
          : undefined,
      `answer to ${target.command.type}`,
      deadlineMs,
    );
    this.serverSends({ ...target, commandId });
    return answer;
  }

  /** @internal */
  attach(socket: FakeSocket): void {
    this.socket = socket;
    this.urls.push(socket.url);
    queueMicrotask(() => {
      socket.serverOpens();
      this.serverSends({ type: "connected", connectionId: "self-check", userSub: "self-check", browserPrefix: this.browserPrefix });
    });
  }

  /** @internal */
  receive(data: string): void {
    if (data === "ping") return;
    const parsed = ExtensionToServerMessageSchema.safeParse(JSON.parse(data));
    if (!parsed.success) {
      this.invalid.push(data.slice(0, 300));
      return;
    }
    this.received.push(parsed.data);
    for (const listener of [...this.listeners]) listener(parsed.data);
  }

  private serverSends(message: ServerToExtensionMessage): void {
    if (!this.socket) throw new Error("the agent has not connected to the fake backend");
    this.socket.serverSends(message);
  }
}

class FakeSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState = FakeSocket.CONNECTING;

  constructor(
    readonly url: string,
    private readonly backend: FakeBackend,
  ) {
    super();
    backend.attach(this);
  }

  send(data: string): void {
    if (this.readyState !== FakeSocket.OPEN) throw new Error("WebSocket is not open");
    this.backend.receive(data);
  }

  close(): void {
    if (this.readyState === FakeSocket.CLOSED) return;
    this.readyState = FakeSocket.CLOSED;
    this.dispatchEvent(new Event("close"));
  }

  serverOpens(): void {
    this.readyState = FakeSocket.OPEN;
    this.dispatchEvent(new Event("open"));
  }

  serverSends(message: ServerToExtensionMessage): void {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
  }
}
