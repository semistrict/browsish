import { z } from "zod";
import {
  ACCESS_WAIT_SLICE_MAX_MS,
  AccessRevokedResultSchema,
  BrowserCommandRequestSchema,
  CommandErrorSchema,
  StoppedResultSchema,
  TabCommandResultSchema,
  TabCommandSchema,
  TabOpenedResultSchema,
} from "./commands";
import { EvaluationApiSchema } from "./browsers";
import { TabGrantSchema } from "./grants";
import { BrowserInventoryResultSchema } from "./inventory";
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

export const AgentNameSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/);

/** Stable device-independent color for each named agent. Names are labels, not credentials. */
export function agentColor(name: string): string {
  let hash = 0;
  for (const char of name) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0;
  const palette = [
    "#2563eb", "#0d9488", "#9333ea", "#db2777", "#d97706", "#0284c7", "#65a30d",
    "#dc2626", "#4f46e5", "#0e7490", "#15803d", "#c2410c", "#a21caf",
  ];
  return palette[hash % palette.length]!;
}

export const EncryptedTabInfoSchema = z.object({
  tabId: z.number().int().positive(),
  shareId: z.string().min(2),
  agent: AgentNameSchema.optional(),
  shareEpoch: z.string().optional(),
  loadRevision: z.number().int().nonnegative().optional(),
  windowId: z.number().int().optional(),
  url: z.string().optional(),
  title: z.string().optional(),
  activeTabGranted: z.boolean(),
  grant: TabGrantSchema.optional(),
});

export type EncryptedTabInfo = z.infer<typeof EncryptedTabInfoSchema>;

export const EncryptedRpcRequestSchema = z.discriminatedUnion("type", [
  BrowserCommandRequestSchema.extend({ agent: AgentNameSchema.optional() }),
  z.object({
    type: z.literal("tabs:list"),
  }),
  z.object({
    type: z.literal("tab:wait_access"),
    agent: AgentNameSchema.optional(),
    browserSessionId: z.string().optional(),
    tabId: z.number().int().positive().optional(),
    tabUrl: z.string().optional(),
    timeoutMs: z.number().int().min(0).max(ACCESS_WAIT_SLICE_MAX_MS).optional(),
  }),
  z.object({
    type: z.literal("tab:command"),
    agent: AgentNameSchema.optional(),
    browserSessionId: z.string().optional(),
    shareEpoch: z.string().optional(),
    tabId: z.number().int().positive().optional(),
    tabUrl: z.string().optional(),
    command: TabCommandSchema,
  }),
]);

export type EncryptedRpcRequest = z.infer<typeof EncryptedRpcRequestSchema>;

export const EncryptedRpcResponseSchema = z.discriminatedUnion("type", [
  BrowserInventoryResultSchema,
  AccessRevokedResultSchema,
  StoppedResultSchema,
  TabOpenedResultSchema.extend({ browserSessionId: z.string().optional() }),
  z.object({
    type: z.literal("browser:command:error"),
    error: CommandErrorSchema,
  }),
  z.object({
    type: z.literal("tabs:list"),
    browserPrefix: z.string().length(1),
    browserName: z.string(),
    tabs: z.array(EncryptedTabInfoSchema),
    browserSessionId: z.string().optional(),
  }),
  z.object({
    type: z.literal("tab:wait_access:result"),
    browserSessionId: z.string().optional(),
    tabId: z.number().int().positive(),
    shareId: z.string().min(2),
    granted: z.boolean(),
    url: z.string().optional(),
    title: z.string().optional(),
    grant: TabGrantSchema.optional(),
  }),
  z.object({
    type: z.literal("tab:command:result"),
    browserSessionId: z.string().optional(),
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
  evaluationApi: EvaluationApiSchema.optional(),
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
