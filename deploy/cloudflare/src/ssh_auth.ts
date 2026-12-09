// GitHub SSH public-key authentication & first-time sign-in link association for browsish-ssh.
//
// Flow:
// 1. User runs `ssh <github-user>@browsish.semistrict.com` (or `ssh browsish.semistrict.com`).
// 2. `browsish-ssh` completes SSH public-key signature verification (proof-of-possession) and
//    calls POST /internal/ssh/resolve with `{ fingerprint, publicKey, sshUsername }`.
// 3. If `fingerprint` is already associated with a Bouncer user in `SshAuthStore`, the Worker
//    immediately returns a live WebSocket URL for that user's persistent Chrome container.
// 4. On first visit, the Worker checks `https://github.com/<sshUsername>.keys` (if valid),
//    creates a short-lived pending challenge, and returns a clickable approval URL
//    (`/ssh/link/<code>`). The user signs in with Bouncer in their browser and approves the key;
//    the association is stored durably in SQLite and the waiting SSH session transitions straight
//    into the live browser.

import { constantTimeEqual } from "./auth.ts";
import { type SqlExec } from "./device_grants.ts";
import { randomShortToken, tokenHash } from "./short_token.ts";

export const SSH_STORE_SHARD = "_ssh";
export const SSH_CHALLENGE_TTL_SEC = 10 * 60;
export const SSH_LINK_PATH_PREFIX = "/ssh/link/";
export const INTERNAL_SSH_SECRET_HEADER = "X-Browsish-Internal-Secret";

const GITHUB_USERNAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const CHALLENGE_CODE_RE = /^[A-Za-z0-9_-]{16,40}$/;
const FINGERPRINT_RE = /^SHA256:[A-Za-z0-9+/=_-]{32,64}$/;
const SUPPORTED_KEY_TYPES = new Set([
  "ssh-ed25519",
  "ssh-rsa",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp521",
  "sk-ssh-ed25519@openssh.com",
  "sk-ecdsa-sha2-nistp256@openssh.com",
]);

export interface SshKeyRecord {
  fingerprint: string;
  userSub: string;
  publicKey: string;
  githubUsername: string | null;
  label: string | null;
  createdAt: number;
  lastUsedAt: number;
}

export interface SshChallengeRecord {
  code: string;
  fingerprint: string;
  publicKey: string;
  sshUsername: string;
  githubUsername: string | null;
  githubVerified: boolean;
  status: "pending" | "approved";
  userSub: string | null;
  expiresAt: number;
  createdAt: number;
}

export type SshPollOutcome =
  | { status: "pending" }
  | {
      status: "approved";
      userSub: string;
      fingerprint: string;
      githubUsername: string | null;
    }
  | { status: "expired" }
  | { status: "invalid" };

export function isValidGitHubUsername(raw: string): boolean {
  const s = raw.trim();
  return GITHUB_USERNAME_RE.test(s) && !s.includes("--");
}

export function isValidChallengeCode(code: string): boolean {
  return CHALLENGE_CODE_RE.test(code);
}

export function isValidFingerprint(fp: string): boolean {
  return FINGERPRINT_RE.test(fp);
}

/**
 * Extracts the canonical `"<key-type> <base64-blob>"` pair from an OpenSSH public key line,
 * stripping any trailing comment so keys from `russh` and `github.com/<user>.keys` compare equal.
 */
export function canonicalOpenSshKey(raw: string): string | null {
  const parts = raw.trim().split(/\s+/);
  if (parts.length < 2) return null;
  const [alg, blob] = parts;
  if (!alg || !blob || !SUPPORTED_KEY_TYPES.has(alg)) return null;
  if (!/^[A-Za-z0-9+/=]{32,2048}$/.test(blob)) return null;
  return `${alg} ${blob}`;
}

/**
 * Checks whether `presentedKey` appears in `https://github.com/<username>.keys`.
 * Fails closed (`false`) on network error, non-200 status, or malformed keys.
 */
export async function verifyGitHubPublicKey(
  username: string,
  presentedKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  const cleanUser = username.trim();
  if (!isValidGitHubUsername(cleanUser)) return false;
  const want = canonicalOpenSshKey(presentedKey);
  if (!want) return false;

  try {
    const res = await fetchImpl(`https://github.com/${encodeURIComponent(cleanUser)}.keys`, {
      headers: {
        Accept: "text/plain",
        "User-Agent": "browsish-ssh/1.0",
      },
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return false;
    const text = await res.text();
    for (const line of text.split(/\r?\n/)) {
      const candidate = canonicalOpenSshKey(line);
      if (candidate && (await constantTimeEqual(candidate, want))) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

export class SshAuthStore {
  private readonly sql: SqlExec;

  constructor(sql: SqlExec) {
    this.sql = sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS ssh_keys (
        fingerprint TEXT PRIMARY KEY,
        user_sub TEXT NOT NULL,
        public_key TEXT NOT NULL,
        github_username TEXT,
        label TEXT,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER NOT NULL
      )
    `);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS ssh_keys_by_user ON ssh_keys (user_sub)`);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS ssh_challenges (
        code TEXT PRIMARY KEY,
        poll_token_hash TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        public_key TEXT NOT NULL,
        ssh_username TEXT NOT NULL,
        github_username TEXT,
        github_verified INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending',
        user_sub TEXT,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      )
    `);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS ssh_challenges_by_exp ON ssh_challenges (expires_at)`);
  }

  lookupKey(fingerprint: string, nowSec: number): SshKeyRecord | null {
    const rows = this.sql
      .exec(
        `SELECT fingerprint, user_sub, public_key, github_username, label, created_at, last_used_at
           FROM ssh_keys WHERE fingerprint = ?`,
        fingerprint,
      )
      .toArray() as Array<Record<string, unknown>>;
    const row = rows[0];
    if (!row) return null;
    this.sql.exec(
      `UPDATE ssh_keys SET last_used_at = ? WHERE fingerprint = ?`,
      nowSec,
      fingerprint,
    );
    return {
      fingerprint: String(row.fingerprint),
      userSub: String(row.user_sub),
      publicKey: String(row.public_key),
      githubUsername: row.github_username ? String(row.github_username) : null,
      label: row.label ? String(row.label) : null,
      createdAt: Number(row.created_at),
      lastUsedAt: nowSec,
    };
  }

  listUserKeys(userSub: string): SshKeyRecord[] {
    const rows = this.sql
      .exec(
        `SELECT fingerprint, user_sub, public_key, github_username, label, created_at, last_used_at
           FROM ssh_keys WHERE user_sub = ? ORDER BY created_at DESC`,
        userSub,
      )
      .toArray() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      fingerprint: String(row.fingerprint),
      userSub: String(row.user_sub),
      publicKey: String(row.public_key),
      githubUsername: row.github_username ? String(row.github_username) : null,
      label: row.label ? String(row.label) : null,
      createdAt: Number(row.created_at),
      lastUsedAt: Number(row.last_used_at),
    }));
  }

  revokeKey(userSub: string, fingerprint: string): boolean {
    const existing = this.sql
      .exec(
        `SELECT fingerprint FROM ssh_keys WHERE user_sub = ? AND fingerprint = ?`,
        userSub,
        fingerprint,
      )
      .toArray();
    if (existing.length === 0) return false;
    this.sql.exec(
      `DELETE FROM ssh_keys WHERE user_sub = ? AND fingerprint = ?`,
      userSub,
      fingerprint,
    );
    return true;
  }

  async createChallenge(
    input: {
      fingerprint: string;
      publicKey: string;
      sshUsername: string;
      githubUsername: string | null;
      githubVerified: boolean;
    },
    nowSec: number,
  ): Promise<{ code: string; pollToken: string; expiresAt: number }> {
    const code = randomShortToken();
    const pollToken = randomShortToken();
    const pollHash = await tokenHash(pollToken);
    const expiresAt = nowSec + SSH_CHALLENGE_TTL_SEC;

    this.sql.exec(
      `INSERT INTO ssh_challenges
         (code, poll_token_hash, fingerprint, public_key, ssh_username, github_username, github_verified, status, user_sub, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?)`,
      code,
      pollHash,
      input.fingerprint,
      input.publicKey,
      input.sshUsername,
      input.githubUsername,
      input.githubVerified ? 1 : 0,
      expiresAt,
      nowSec,
    );

    return { code, pollToken, expiresAt };
  }

  getChallenge(code: string, nowSec: number): SshChallengeRecord | null {
    const rows = this.sql
      .exec(
        `SELECT code, fingerprint, public_key, ssh_username, github_username, github_verified, status, user_sub, expires_at, created_at
           FROM ssh_challenges WHERE code = ?`,
        code,
      )
      .toArray() as Array<Record<string, unknown>>;
    const row = rows[0];
    if (!row) return null;
    if (Number(row.expires_at) <= nowSec) return null;
    return {
      code: String(row.code),
      fingerprint: String(row.fingerprint),
      publicKey: String(row.public_key),
      sshUsername: String(row.ssh_username),
      githubUsername: row.github_username ? String(row.github_username) : null,
      githubVerified: Number(row.github_verified) === 1,
      status: row.status === "approved" ? "approved" : "pending",
      userSub: row.user_sub ? String(row.user_sub) : null,
      expiresAt: Number(row.expires_at),
      createdAt: Number(row.created_at),
    };
  }

  approveChallenge(
    code: string,
    approval: {
      userSub: string;
      githubUsername: string | null;
      githubVerified: boolean;
      label: string | null;
    },
    nowSec: number,
  ): SshKeyRecord | null {
    const ch = this.getChallenge(code, nowSec);
    if (!ch || ch.status !== "pending") return null;

    const ghUser = approval.githubUsername ?? ch.githubUsername;
    const ghVerified = approval.githubVerified || ch.githubVerified;

    this.sql.exec(
      `INSERT INTO ssh_keys (fingerprint, user_sub, public_key, github_username, label, created_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(fingerprint) DO UPDATE SET
         user_sub = excluded.user_sub,
         public_key = excluded.public_key,
         github_username = excluded.github_username,
         label = excluded.label,
         last_used_at = excluded.last_used_at`,
      ch.fingerprint,
      approval.userSub,
      ch.publicKey,
      ghUser,
      approval.label,
      nowSec,
      nowSec,
    );

    this.sql.exec(
      `UPDATE ssh_challenges
          SET status = 'approved', user_sub = ?, github_username = ?, github_verified = ?
        WHERE code = ?`,
      approval.userSub,
      ghUser,
      ghVerified ? 1 : 0,
      code,
    );

    return {
      fingerprint: ch.fingerprint,
      userSub: approval.userSub,
      publicKey: ch.publicKey,
      githubUsername: ghUser,
      label: approval.label,
      createdAt: nowSec,
      lastUsedAt: nowSec,
    };
  }

  async pollChallenge(code: string, pollToken: string, nowSec: number): Promise<SshPollOutcome> {
    const rows = this.sql
      .exec(
        `SELECT poll_token_hash, fingerprint, github_username, status, user_sub, expires_at
           FROM ssh_challenges WHERE code = ?`,
        code,
      )
      .toArray() as Array<Record<string, unknown>>;
    const row = rows[0];
    if (!row) return { status: "expired" };

    const presentedHash = await tokenHash(pollToken);
    if (!(await constantTimeEqual(presentedHash, String(row.poll_token_hash)))) {
      return { status: "invalid" };
    }

    if (Number(row.expires_at) <= nowSec) {
      this.sql.exec(`DELETE FROM ssh_challenges WHERE code = ?`, code);
      return { status: "expired" };
    }

    if (row.status === "approved" && row.user_sub) {
      this.sql.exec(`DELETE FROM ssh_challenges WHERE code = ?`, code);
      return {
        status: "approved",
        userSub: String(row.user_sub),
        fingerprint: String(row.fingerprint),
        githubUsername: row.github_username ? String(row.github_username) : null,
      };
    }

    return { status: "pending" };
  }

  collect(nowSec: number): void {
    this.sql.exec(`DELETE FROM ssh_challenges WHERE expires_at <= ?`, nowSec);
  }
}

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function sshPageShell(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} · Browsish</title>
  <style>
    :root { color-scheme: dark; }
    body {
      margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px;
      background: radial-gradient(circle at top, #0f172a, #070b14 70%);
      color: #e2e8f0; font-family: Inter, ui-sans-serif, system-ui, -apple-system, sans-serif;
    }
    .card {
      width: 100%; max-width: 520px; background: #0d1424; border: 1px solid #1e293b;
      border-radius: 16px; padding: 28px; box-shadow: 0 24px 60px rgba(0,0,0,0.45);
    }
    h1 { margin: 0 0 8px; font-size: 20px; font-weight: 600; }
    p { margin: 0 0 16px; color: #94a3b8; font-size: 14px; line-height: 1.5; }
    .kv {
      background: #070b14; border: 1px solid #1e293b; border-radius: 10px;
      padding: 12px 14px; margin-bottom: 16px; font-size: 13px;
    }
    .kv div { display: flex; justify-content: space-between; gap: 12px; padding: 4px 0; }
    .kv .k { color: #64748b; }
    .kv .v { font-family: "JetBrains Mono", ui-monospace, monospace; word-break: break-all; text-align: right; }
    .badge {
      display: inline-block; padding: 3px 9px; border-radius: 999px; font-size: 12px;
      font-weight: 500; margin-bottom: 14px;
    }
    .badge-ok { background: rgba(16,185,129,0.16); color: #34d399; border: 1px solid rgba(16,185,129,0.35); }
    .badge-warn { background: rgba(245,158,11,0.14); color: #fbbf24; border: 1px solid rgba(245,158,11,0.35); }
    .error {
      background: rgba(239,68,68,0.14); border: 1px solid rgba(239,68,68,0.35);
      color: #fca5a5; padding: 10px 12px; border-radius: 10px; font-size: 13px; margin-bottom: 14px;
    }
    label { display: block; font-size: 13px; color: #cbd5e1; margin-bottom: 6px; }
    input[type=text] {
      width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 10px;
      border: 1px solid #334155; background: #070b14; color: #f8fafc; font-size: 14px;
      margin-bottom: 16px; font-family: "JetBrains Mono", ui-monospace, monospace;
    }
    button {
      width: 100%; padding: 12px 16px; border-radius: 10px; border: 0;
      background: #0284c7; color: #fff; font-size: 15px; font-weight: 600; cursor: pointer;
    }
    button:hover { background: #0369a1; }
  </style>
</head>
<body>
  <main class="card">${body}</main>
</body>
</html>`;
}

export function renderSshApprovePage(opts: {
  challenge: SshChallengeRecord;
  userEmail: string;
  error?: string | null;
}): string {
  const { challenge, userEmail, error } = opts;
  const keyType = challenge.publicKey.split(/\s+/)[0] || "ssh";
  const badge =
    challenge.githubVerified && challenge.githubUsername
      ? `<div class="badge badge-ok">✓ Verified via github.com/${escapeHtml(challenge.githubUsername)}.keys</div>`
      : `<div class="badge badge-warn">Key signature verified by SSH · GitHub handle optional</div>`;

  const ghInput = challenge.githubVerified
    ? `<input type="hidden" name="github_username" value="${escapeHtml(challenge.githubUsername ?? "")}" />`
    : `<label for="gh">GitHub username (optional — verified against github.com/&lt;user&gt;.keys)</label>
       <input id="gh" type="text" name="github_username" value="${escapeHtml(challenge.sshUsername)}" placeholder="octocat" autocomplete="off" />`;

  return sshPageShell(
    "Link SSH Key",
    `<h1>Link SSH key to Browsish</h1>
     <p>Signed in as <strong>${escapeHtml(userEmail)}</strong>. Approving lets this SSH public key open your Browsish browser right in your terminal without signing in again.</p>
     ${badge}
     ${error ? `<div class="error">${escapeHtml(error)}</div>` : ""}
     <div class="kv">
       <div><span class="k">Fingerprint</span><span class="v">${escapeHtml(challenge.fingerprint)}</span></div>
       <div><span class="k">Key Type</span><span class="v">${escapeHtml(keyType)}</span></div>
       <div><span class="k">SSH User</span><span class="v">${escapeHtml(challenge.sshUsername)}</span></div>
     </div>
     <form method="POST">
       ${ghInput}
       <button type="submit">Approve &amp; Link SSH Key</button>
     </form>`,
  );
}

export function renderSshApprovedPage(opts: {
  fingerprint: string;
  githubUsername: string | null;
}): string {
  const ghNote = opts.githubUsername
    ? ` associated with <strong>@${escapeHtml(opts.githubUsername)}</strong>`
    : "";
  return sshPageShell(
    "SSH Key Linked",
    `<h1>SSH key linked</h1>
     <div class="badge badge-ok">✓ Ready in your terminal</div>
     <p>Key <code>${escapeHtml(opts.fingerprint)}</code>${ghNote} is now linked to your Browsish account.</p>
     <p>You can close this tab and switch back to your terminal — your browser session is launching automatically.</p>`,
  );
}

export function renderSshErrorPage(title: string, message: string): string {
  return sshPageShell(
    title,
    `<h1>${escapeHtml(title)}</h1>
     <div class="error">${escapeHtml(message)}</div>
     <p>Reconnect with <code>ssh</code> to request a fresh sign-in link.</p>`,
  );
}
