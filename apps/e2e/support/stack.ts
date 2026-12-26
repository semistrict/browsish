/**
 * The pieces every full-stack run needs: a fake Bouncer, the real backend Worker, the real
 * extension built against both, and an MCP client.
 */
import { base64UrlEncode, generateOriginKeyPair, type JwksDocument } from "@bouncer/client";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { unstable_startWorker } from "wrangler";

export const REPO_ROOT = resolve(import.meta.dirname, "../../..");
export const BOUNCER_ORIGIN = "https://loopin.semistrict.com";
const encoder = new TextEncoder();
const execFileAsync = promisify(execFile);

export interface FakeBouncerServer {
  issuer: string;
  signAccessToken(sub: string, aud: string): string;
  close(): void;
}

export async function startFakeBouncer(): Promise<FakeBouncerServer> {
  const sigKeys = ml_dsa65.keygen(crypto.getRandomValues(new Uint8Array(32)));
  const kemKeys = ml_kem768.keygen();
  const suffix = crypto.randomUUID().slice(0, 8);
  const sigKid = `e2e-sig-${suffix}`;
  const kemKid = `e2e-kem-${suffix}`;
  const jwks: JwksDocument = {
    keys: [
      { kty: "AKP", alg: "ML-DSA-65", use: "sig", kid: sigKid, pub: base64UrlEncode(sigKeys.publicKey) },
      { kty: "AKP", alg: "ML-KEM-768", use: "enc", kid: kemKid, pub: base64UrlEncode(kemKeys.publicKey) },
    ],
  };

  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname === "/.well-known/jwks.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(jwks));
      return;
    }
    res.writeHead(404);
    res.end("Not found");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected numeric port");
  const issuer = `http://127.0.0.1:${addr.port}`;

  function signAccessToken(sub: string, aud: string): string {
    const nowSec = Math.floor(Date.now() / 1000);
    const headerB64 = base64UrlEncode(encoder.encode(JSON.stringify({ alg: "ML-DSA-65", typ: "at+jwt", kid: sigKid })));
    const payloadB64 = base64UrlEncode(
      encoder.encode(
        JSON.stringify({
          iss: issuer,
          aud,
          sub,
          client_id: aud === BOUNCER_ORIGIN ? BOUNCER_ORIGIN : "e2e_mcp_client",
          scope: "openid offline_access",
          actor_type: "user",
          role: "member",
          roles: ["member"],
          permissions: [],
          iat: nowSec,
          exp: nowSec + 7200,
        }),
      ),
    );
    const sig = ml_dsa65.sign(encoder.encode(`${headerB64}.${payloadB64}`), sigKeys.secretKey);
    return `${headerB64}.${payloadB64}.${base64UrlEncode(sig)}`;
  }

  return {
    issuer,
    signAccessToken,
    close: () => server.close(),
  };
}

/** Runs the real backend Worker, which trusts tokens `bouncer` signs. */
export async function startBackend(bouncer: FakeBouncerServer) {
  const { seed } = await generateOriginKeyPair();
  const worker = await unstable_startWorker({
    config: resolve(REPO_ROOT, "apps/backend/wrangler.jsonc"),
    dev: {
      server: { hostname: "127.0.0.1", port: 0 },
      inspector: false,
      liveReload: false,
      persist: false,
    },
    bindings: {
      BOUNCER_ORIGIN_SEED: { type: "secret_text", value: seed },
      BOUNCER_ISSUER: { type: "plain_text", value: bouncer.issuer },
      BOUNCER_ORIGIN: { type: "plain_text", value: BOUNCER_ORIGIN },
    },
  });
  return { origin: (await worker.url).origin, dispose: () => worker.dispose() };
}

/** Builds the extension into `outDir` against `backendUrl`: the store's, or the one built into Browsish. */
export async function buildExtension(
  outDir: string,
  { backendUrl, bouncerIssuer, flavor = "store" }: { backendUrl: string; bouncerIssuer: string; flavor?: "store" | "browsish" },
): Promise<void> {
  await execFileAsync("pnpm", ["run", flavor === "browsish" ? "build:browsish" : "build"], {
    cwd: resolve(REPO_ROOT, "apps/extension"),
    env: {
      ...process.env,
      LOOPIN_EXT_OUT_DIR: outDir,
      VITE_BACKEND_URL: backendUrl,
      VITE_BOUNCER_ISSUER: bouncerIssuer,
    },
  });
}

export async function createMcpClient(workerOrigin: string, accessToken: string): Promise<Client> {
  const client = new Client({ name: "loopin-e2e-client", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL("/mcp", workerOrigin), {
    requestInit: {
      headers: { Authorization: `Bearer ${accessToken}` },
    },
  });
  await client.connect(transport);
  return client;
}

type ToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export async function callMcpTool(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ text: string; images: Array<{ data: string; mimeType: string }>; isError: boolean }> {
  const result = await client.callTool({ name, arguments: args });
  const content = (result.content ?? []) as ToolContent[];
  const text = content
    .filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text)
    .join("\n");
  const images = content
    .filter((c): c is { type: "image"; data: string; mimeType: string } => c.type === "image")
    .map((c) => ({ data: c.data, mimeType: c.mimeType }));
  return { text, images, isError: Boolean(result.isError) };
}
