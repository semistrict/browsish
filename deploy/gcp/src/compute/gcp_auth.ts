// Google Cloud OAuth2 access token provider for Cloud Run / GCE Metadata Server
// (with an optional GCP_ACCESS_TOKEN override for local dev & tests).

const METADATA_TOKEN_URL =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";

export interface GcpTokenProvider {
  getAccessToken(): Promise<string>;
}

export class MetadataTokenProvider implements GcpTokenProvider {
  private cachedToken: string | null = null;
  private expiresAtMs = 0;

  async getAccessToken(): Promise<string> {
    const envOverride = process.env.GCP_ACCESS_TOKEN?.trim();
    if (envOverride) return envOverride;

    const now = Date.now();
    if (this.cachedToken && now < this.expiresAtMs - 60_000) {
      return this.cachedToken;
    }

    const res = await fetch(METADATA_TOKEN_URL, {
      headers: { "Metadata-Flavor": "Google" },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Failed to fetch GCP metadata token (${res.status}): ${text.slice(0, 200)}`);
    }
    const data = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!data.access_token) {
      throw new Error("GCP metadata token response missing access_token");
    }
    this.cachedToken = data.access_token;
    this.expiresAtMs = now + Math.max(60, Number(data.expires_in ?? 300)) * 1000;
    return this.cachedToken;
  }
}
