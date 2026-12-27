import { z } from "zod";
import {
  AgentCommandResultSchema,
  AgentCommandSchema,
  BrowserCommandRequestSchema,
  CommandErrorSchema,
  TabCommandSchema,
} from "./commands";
import { EncryptedEnvelopeSchema } from "./e2ee";
import { EvaluationApiSchema } from "./browsers";
import { TabGrantSchema } from "./grants";
import { RelayErrorCodeSchema } from "./relay";

export const AttachedTabSchema = z.object({
  tabKey: z.string().min(1),
  tabId: z.number().int().positive(),
  /** `<browser prefix><tab ID>`; see ids.ts. */
  shareId: z.string().min(2),
  browserName: z.string().optional(),
  windowId: z.number().int().optional(),
  url: z.string().optional(),
  title: z.string().optional(),
  activeTabGranted: z.boolean(),
  grant: TabGrantSchema.optional(),
  attachedAt: z.number().int(),
  updatedAt: z.number().int(),
});

export type AttachedTab = z.infer<typeof AttachedTabSchema>;

export const CommandRecordSchema = z.object({
  id: z.string(),
  tabKey: z.string().nullable(),
  tabId: z.number().int().positive().nullable(),
  command: AgentCommandSchema,
  status: z.enum(["pending", "completed", "failed", "timeout"]),
  result: AgentCommandResultSchema.nullable(),
  error: CommandErrorSchema.nullable(),
  createdAt: z.number().int(),
  completedAt: z.number().int().nullable(),
});

export type CommandRecord = z.infer<typeof CommandRecordSchema>;

export const TabDetachReasonSchema = z.enum([
  "user_stopped",
  "tab_closed",
  "tab_replaced",
  "extension_reloaded",
  "signed_out",
  "e2ee_only",
  "agent_revoked",
  "agent_stopped",
]);

export type TabDetachReason = z.infer<typeof TabDetachReasonSchema>;

export const RecentTabDetachSchema = z.object({
  tabId: z.number().int().positive(),
  shareId: z.string().min(2).optional(),
  browserName: z.string().optional(),
  url: z.string().optional(),
  title: z.string().optional(),
  reason: TabDetachReasonSchema,
  detachedAt: z.number().int(),
});

export type RecentTabDetach = z.infer<typeof RecentTabDetachSchema>;

export const UserStatusSchema = z.object({
  userSub: z.string(),
  extensionConnected: z.boolean(),
  extensionConnections: z.number().int().min(0),
  currentTabKey: z.string().nullable(),
  tabs: z.array(AttachedTabSchema),
  recentDetaches: z.array(RecentTabDetachSchema).optional(),
});

export type UserStatus = z.infer<typeof UserStatusSchema>;

// Messages sent FROM Extension TO UserDO
export const ExtensionToServerMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("browser:announce"),
    evaluationApi: EvaluationApiSchema.optional(),
    browserName: z.string().min(1).max(128),
  }),
  z.object({
    type: z.literal("tab:attached"),
    tab: z.object({
      tabId: z.number().int().positive(),
      browserName: z.string().optional(),
      windowId: z.number().int().optional(),
      url: z.string().optional(),
      title: z.string().optional(),
      activeTabGranted: z.boolean(),
      grant: TabGrantSchema.optional(),
    }),
  }),
  z.object({
    type: z.literal("tab:grant_revoked"),
    tabId: z.number().int().positive(),
    reason: z.string().optional(),
  }),
  z.object({
    type: z.literal("tab:detached"),
    tabId: z.number().int().positive(),
    reason: TabDetachReasonSchema.optional(),
    browserName: z.string().optional(),
    url: z.string().optional(),
    title: z.string().optional(),
  }),
  z.object({
    type: z.literal("command:response"),
    commandId: z.string().min(1),
    ok: z.literal(true),
    result: AgentCommandResultSchema,
  }),
  z.object({
    type: z.literal("command:error"),
    commandId: z.string().min(1),
    ok: z.literal(false),
    error: CommandErrorSchema,
  }),
  z.object({
    type: z.literal("tabs:clear_plaintext"),
    evaluationApi: EvaluationApiSchema.optional(),
  }),
  z.object({
    type: z.literal("peer:announce"),
    deviceCert: z.string().min(40),
  }),
  z.object({
    type: z.literal("relay:response"),
    envelope: EncryptedEnvelopeSchema,
  }),
  z.object({
    type: z.literal("relay:error"),
    envelopeId: z.string().min(8).max(128),
    code: RelayErrorCodeSchema,
    message: z.string(),
  }),
]);

export type ExtensionToServerMessage = z.infer<typeof ExtensionToServerMessageSchema>;

export const UpgradeRequiredMessageSchema = z.object({
  type: z.literal("upgrade_required"),
  minVersion: z.string().min(1),
  currentVersion: z.string().min(1).optional(),
  message: z.string().min(1),
  upgradeUrl: z.string().url().optional(),
});

export type UpgradeRequiredMessage = z.infer<typeof UpgradeRequiredMessageSchema>;

// Messages sent FROM UserDO TO Extension
export const ServerToExtensionMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("connected"),
    connectionId: z.string(),
    userSub: z.string(),
    /** This browser's share ID prefix, unique within the user; see ids.ts. */
    browserPrefix: z.string().length(1),
  }),
  BrowserCommandRequestSchema.extend({ commandId: z.string() }),
  z.object({
    type: z.literal("command:dispatch"),
    commandId: z.string(),
    tabId: z.number().int().positive(),
    command: TabCommandSchema,
  }),
  z.object({
    type: z.literal("relay:request"),
    envelope: EncryptedEnvelopeSchema,
  }),
  UpgradeRequiredMessageSchema,
  z.object({
    type: z.literal("error"),
    message: z.string(),
  }),
]);

export type ServerToExtensionMessage = z.infer<typeof ServerToExtensionMessageSchema>;
export type HostedCommand = Extract<ServerToExtensionMessage, { type: "command:dispatch" | "browser:command" }>;
