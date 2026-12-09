// BrowsishLinks: one shard of the link registry (link_registry.ts), named by its shard character,
// plus SSH public-key associations and sign-in challenges on the `"_ssh"` shard (ssh_auth.ts).

import { DurableObject } from "cloudflare:workers";
import type { Capability } from "./capability_link.ts";
import { type LinkRecord, LinkStore, type SharedTabLinkSummary } from "./link_registry.ts";
import {
  SshAuthStore,
  type SshChallengeRecord,
  type SshKeyRecord,
  type SshPollOutcome,
} from "./ssh_auth.ts";

const COLLECT_EVERY_MS = 24 * 60 * 60 * 1000;

export class BrowsishLinks extends DurableObject<Record<string, unknown>> {
  private readonly store: LinkStore;
  private sshStore: SshAuthStore | null = null;

  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
    super(ctx, env);
    this.store = new LinkStore(ctx.storage.sql);
  }

  private ssh(): SshAuthStore {
    if (!this.sshStore) {
      this.sshStore = new SshAuthStore(this.ctx.storage.sql);
    }
    return this.sshStore;
  }

  private async ensureAlarm(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now() + COLLECT_EVERY_MS);
    }
  }

  async mint(shard: string, cap: Capability): Promise<string> {
    const id = this.store.mint(shard, cap, Math.floor(Date.now() / 1000));
    await this.ensureAlarm();
    return id;
  }

  async get(id: string): Promise<LinkRecord | null> {
    return this.store.get(id);
  }

  async markOpened(id: string): Promise<void> {
    this.store.markOpened(id);
  }

  async listSharedTabs(instanceId: string, bootId: string): Promise<SharedTabLinkSummary[]> {
    return this.store.listSharedTabs(instanceId, bootId, Math.floor(Date.now() / 1000));
  }

  async sshLookupKey(fingerprint: string): Promise<SshKeyRecord | null> {
    return this.ssh().lookupKey(fingerprint, Math.floor(Date.now() / 1000));
  }

  async sshListUserKeys(userSub: string): Promise<SshKeyRecord[]> {
    return this.ssh().listUserKeys(userSub);
  }

  async sshRevokeKey(userSub: string, fingerprint: string): Promise<boolean> {
    return this.ssh().revokeKey(userSub, fingerprint);
  }

  async sshCreateChallenge(input: {
    fingerprint: string;
    publicKey: string;
    sshUsername: string;
    githubUsername: string | null;
    githubVerified: boolean;
  }): Promise<{ code: string; pollToken: string; expiresAt: number }> {
    const res = await this.ssh().createChallenge(input, Math.floor(Date.now() / 1000));
    await this.ensureAlarm();
    return res;
  }

  async sshGetChallenge(code: string): Promise<SshChallengeRecord | null> {
    return this.ssh().getChallenge(code, Math.floor(Date.now() / 1000));
  }

  async sshApproveChallenge(
    code: string,
    approval: {
      userSub: string;
      githubUsername: string | null;
      githubVerified: boolean;
      label: string | null;
    },
  ): Promise<SshKeyRecord | null> {
    return this.ssh().approveChallenge(code, approval, Math.floor(Date.now() / 1000));
  }

  async sshPollChallenge(code: string, pollToken: string): Promise<SshPollOutcome> {
    return this.ssh().pollChallenge(code, pollToken, Math.floor(Date.now() / 1000));
  }

  async alarm(): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    this.store.collect(now);
    this.ssh().collect(now);
    await this.ctx.storage.setAlarm(Date.now() + COLLECT_EVERY_MS);
  }
}
