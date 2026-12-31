// The address bar can be ahead of Chromium. Keep the requested address separate
// from the committed URL used by sharing, permissions and other page actions.
export class MobileNavigation {
  private pending: { url: string; committed: boolean } | null = null;
  private timeout = 0;
  private readonly superseded = new Set<string>();

  constructor(
    private readonly cover: HTMLElement,
    private readonly page: HTMLElement[],
    private readonly onFinish: () => void,
  ) {}

  get address(): string | undefined {
    return this.pending?.url;
  }

  begin(url: string): void {
    if (this.pending) this.superseded.add(normalize(this.pending.url));
    this.superseded.delete(normalize(url));
    this.pending = { url, committed: false };
    this.cover.hidden = false;
    for (const el of this.page) el.inert = true;
    // A rejected URL, cancelled beforeunload or download may never commit.
    this.expireAfter(15_000);
  }

  onMeta(previous: string, url: string, loading: boolean): void {
    if (!this.pending || this.pending.committed) return;
    // Cursor and title updates from the previous document can arrive in flight.
    if (this.superseded.has(normalize(url))) return;
    if (url === previous && !(loading && normalize(url) === normalize(this.pending.url))) return;
    if (!loading && previous.split("#")[0] === url.split("#")[0]) {
      this.finish();
      return;
    }
    this.pending = { url, committed: true };
    // Older native hosts only report a scene if its dimensions change.
    this.expireAfter(1200);
  }

  onScene(): void {
    if (this.pending?.committed) this.finish();
  }

  finish(): void {
    if (!this.pending) return;
    window.clearTimeout(this.timeout);
    this.superseded.clear();
    this.pending = null;
    this.cover.hidden = true;
    for (const el of this.page) el.inert = false;
    this.onFinish();
  }

  private expireAfter(ms: number): void {
    window.clearTimeout(this.timeout);
    this.timeout = window.setTimeout(() => this.finish(), ms);
  }
}

function normalize(address: string): string {
  try {
    return new URL(address).href;
  } catch {
    return address;
  }
}
