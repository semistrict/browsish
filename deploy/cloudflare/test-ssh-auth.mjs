import assert from "node:assert/strict";
import test from "node:test";
import {
  canonicalOpenSshKey,
  isValidChallengeCode,
  isValidGitHubUsername,
  renderSshApprovedPage,
  renderSshApprovePage,
  SSH_CHALLENGE_TTL_SEC,
  SshAuthStore,
  verifyGitHubPublicKey,
} from "./src/ssh_auth.ts";
import { memorySql } from "./test-sql.mjs";

const NOW = 1_750_000_000;
const KEY_BLOB = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
const OTHER_KEY_BLOB = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const FINGERPRINT = "SHA256:abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";

test("canonicalOpenSshKey strips comments and rejects invalid key types", () => {
  assert.equal(canonicalOpenSshKey(`${KEY_BLOB} ramon@laptop`), KEY_BLOB);
  assert.equal(canonicalOpenSshKey("ssh-dss AAAAB3NzaC1kc3MAAACB..."), null);
  assert.equal(canonicalOpenSshKey("not-a-key"), null);
  assert.equal(isValidGitHubUsername("octocat"), true);
  assert.equal(isValidGitHubUsername("bad--name"), false);
  assert.equal(isValidGitHubUsername("../evil"), false);
});

test("verifyGitHubPublicKey matches against github.com/<user>.keys and fails closed", async () => {
  const fakeFetch = async (url) => {
    if (url === "https://github.com/octocat.keys") {
      return new Response(`${OTHER_KEY_BLOB}\n${KEY_BLOB}\n`, { status: 200 });
    }
    return new Response("Not Found", { status: 404 });
  };

  assert.equal(await verifyGitHubPublicKey("octocat", `${KEY_BLOB} local`, fakeFetch), true);
  assert.equal(await verifyGitHubPublicKey("octocat", "ssh-ed25519 AAAA" + "C".repeat(60), fakeFetch), false);
  assert.equal(await verifyGitHubPublicKey("missing-user", KEY_BLOB, fakeFetch), false);
  assert.equal(await verifyGitHubPublicKey("../bad", KEY_BLOB, fakeFetch), false);
});

test("first-time challenge links SSH key persistently and redeems once", async () => {
  const store = new SshAuthStore(memorySql());

  assert.equal(store.lookupKey(FINGERPRINT, NOW), null);

  const { code, pollToken, expiresAt } = await store.createChallenge(
    {
      fingerprint: FINGERPRINT,
      publicKey: KEY_BLOB,
      sshUsername: "octocat",
      githubUsername: "octocat",
      githubVerified: true,
    },
    NOW,
  );
  assert.equal(isValidChallengeCode(code), true);
  assert.equal(expiresAt, NOW + SSH_CHALLENGE_TTL_SEC);

  // Wrong poll token is rejected without leaking state.
  assert.deepEqual(await store.pollChallenge(code, "wrong-token", NOW + 1), { status: "invalid" });
  // Valid poll token sees pending.
  assert.deepEqual(await store.pollChallenge(code, pollToken, NOW + 2), { status: "pending" });

  // User signs in via Bouncer and approves the challenge.
  const linked = store.approveChallenge(
    code,
    {
      userSub: "user-sub-123",
      githubUsername: "octocat",
      githubVerified: true,
      label: "github:@octocat",
    },
    NOW + 10,
  );
  assert.ok(linked);
  assert.equal(linked.userSub, "user-sub-123");
  assert.equal(linked.githubUsername, "octocat");

  // Polling now returns approved once and consumes the challenge.
  const outcome = await store.pollChallenge(code, pollToken, NOW + 11);
  assert.deepEqual(outcome, {
    status: "approved",
    userSub: "user-sub-123",
    fingerprint: FINGERPRINT,
    githubUsername: "octocat",
  });
  assert.deepEqual(await store.pollChallenge(code, pollToken, NOW + 12), { status: "expired" });

  // Subsequent SSH connections resolve immediately from ssh_keys without a new sign-in link.
  const found = store.lookupKey(FINGERPRINT, NOW + 100);
  assert.ok(found);
  assert.equal(found.userSub, "user-sub-123");
  assert.equal(found.githubUsername, "octocat");
  assert.equal(found.lastUsedAt, NOW + 100);

  // Key management: list and revoke.
  assert.equal(store.listUserKeys("user-sub-123").length, 1);
  assert.equal(store.revokeKey("other-user", FINGERPRINT), false);
  assert.equal(store.revokeKey("user-sub-123", FINGERPRINT), true);
  assert.equal(store.lookupKey(FINGERPRINT, NOW + 200), null);
});

test("expired challenges fail closed and are cleaned up by collect()", async () => {
  const store = new SshAuthStore(memorySql());
  const { code, pollToken } = await store.createChallenge(
    {
      fingerprint: FINGERPRINT,
      publicKey: KEY_BLOB,
      sshUsername: "ramon",
      githubUsername: null,
      githubVerified: false,
    },
    NOW,
  );

  const afterExpiry = NOW + SSH_CHALLENGE_TTL_SEC + 1;
  assert.equal(store.getChallenge(code, afterExpiry), null);
  assert.deepEqual(await store.pollChallenge(code, pollToken, afterExpiry), { status: "expired" });
  store.collect(afterExpiry);
});

test("approval HTML pages escape untrusted fields", () => {
  const html = renderSshApprovePage({
    challenge: {
      code: "abc",
      fingerprint: FINGERPRINT,
      publicKey: KEY_BLOB,
      sshUsername: "<script>alert(1)</script>",
      githubUsername: "octocat",
      githubVerified: true,
      status: "pending",
      userSub: null,
      expiresAt: NOW + 600,
      createdAt: NOW,
    },
    userEmail: "user@example.com",
  });
  assert.ok(!html.includes("<script>alert(1)</script>"));
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(html.includes("Verified via github.com/octocat.keys"));

  const doneHtml = renderSshApprovedPage({
    fingerprint: FINGERPRINT,
    githubUsername: "octocat",
  });
  assert.ok(doneHtml.includes("@octocat"));
});
