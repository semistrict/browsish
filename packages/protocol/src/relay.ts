import { z } from "zod";
import {
  BrowserCommandRequestSchema,
  CommandErrorSchema,
  TabCommandResultSchema,
  TabCommandSchema,
  TabOpenedResultSchema,
} from "./commands";
import { EncryptedEnvelopeSchema } from "./e2ee";

export const RelayErrorCodeSchema = z.enum([
  "PEER_OFFLINE",
  "PEER_DISCONNECTED",
  "RELAY_TIMEOUT",
  "UNPAIRED_CLIENT",
  "CERT_EXPIRED",
  "CERT_INVALID",
  "PAIRING_NOT_ACTIVE",
  "PAIRING_EXPIRED",
  "DECRYPTION_FAILED",
  "REPLAY_DETECTED",
  "INVALID_ENVELOPE",
]);

export type RelayErrorCode = z.infer<typeof RelayErrorCodeSchema>;

export const RelayErrorSchema = z.object({
  code: RelayErrorCodeSchema,
  message: z.string(),
});

export type RelayError = z.infer<typeof RelayErrorSchema>;

export const PairHelloPayloadSchema = z.object({
  cliName: z.string().min(1).max(128),
});

export type PairHelloPayload = z.infer<typeof PairHelloPayloadSchema>;

export const PairAckPayloadSchema = z.object({
  browserPrefix: z.string().length(1),
  browserName: z.string().min(1).max(128),
});

export type PairAckPayload = z.infer<typeof PairAckPayloadSchema>;

export const EncryptedTabInfoSchema = z.object({
  tabId: z.number().int().positive(),
  shareId: z.string().min(2),
  windowId: z.number().int().optional(),
  url: z.string().optional(),
  title: z.string().optional(),
  activeTabGranted: z.boolean(),
});

export type EncryptedTabInfo = z.infer<typeof EncryptedTabInfoSchema>;

export const EncryptedRpcRequestSchema = z.discriminatedUnion("type", [
  BrowserCommandRequestSchema,
  z.object({
    type: z.literal("tabs:list"),
  }),
  z.object({
    type: z.literal("tab:command"),
    tabId: z.number().int().positive().optional(),
    tabUrl: z.string().optional(),
    command: TabCommandSchema,
  }),
]);

export type EncryptedRpcRequest = z.infer<typeof EncryptedRpcRequestSchema>;

export const EncryptedRpcResponseSchema = z.discriminatedUnion("type", [
  TabOpenedResultSchema,
  z.object({
    type: z.literal("browser:command:error"),
    error: CommandErrorSchema,
  }),
  z.object({
    type: z.literal("tabs:list"),
    browserPrefix: z.string().length(1),
    browserName: z.string(),
    tabs: z.array(EncryptedTabInfoSchema),
  }),
  z.object({
    type: z.literal("tab:command:result"),
    tabId: z.number().int().positive(),
    shareId: z.string().min(2),
    result: TabCommandResultSchema,
  }),
  z.object({
    type: z.literal("tab:command:error"),
    tabId: z.number().int().positive().optional(),
    error: CommandErrorSchema,
  }),
]);

export type EncryptedRpcResponse = z.infer<typeof EncryptedRpcResponseSchema>;

export const RelayPeerInfoSchema = z.object({
  browserPrefix: z.string().length(1),
  connectionId: z.string().min(1),
  /** Bouncer-signed device certificate (bouncer-device-cert+jwt) announced by the browser. */
  deviceCert: z.string().min(40).optional(),
});

export type RelayPeerInfo = z.infer<typeof RelayPeerInfoSchema>;

export const RelayPeersResponseSchema = z.object({
  peers: z.array(RelayPeerInfoSchema),
});

export type RelayPeersResponse = z.infer<typeof RelayPeersResponseSchema>;

export const RelaySendRequestSchema = z.object({
  browserPrefix: z.string().length(1),
  envelope: EncryptedEnvelopeSchema,
  timeoutMs: z.number().int().min(1_000).max(60_000).optional(),
});

export type RelaySendRequest = z.infer<typeof RelaySendRequestSchema>;

export const RelaySendResponseSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    envelope: EncryptedEnvelopeSchema,
  }),
  z.object({
    ok: z.literal(false),
    error: RelayErrorSchema,
  }),
]);

export type RelaySendResponse = z.infer<typeof RelaySendResponseSchema>;
