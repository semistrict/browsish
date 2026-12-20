// BrowsishLinks: one shard of the link registry (link_registry.ts), named by its shard character.

import { DurableObject } from "cloudflare:workers";
import type { Capability } from "@browsish/control-plane/capability_link";
import { type LinkRecord, LinkStore, type SharedTabLinkSummary } from "@browsish/control-plane/link_registry";

const COLLECT_EVERY_MS = 24 * 60 * 60 * 1000;

export class BrowsishLinks extends DurableObject<Record<string, unknown>> {
  private readonly store: LinkStore;

  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
    super(ctx, env);
    this.store = new LinkStore(ctx.storage.sql);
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

  async alarm(): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    this.store.collect(now);
    await this.ctx.storage.setAlarm(Date.now() + COLLECT_EVERY_MS);
  }
}
