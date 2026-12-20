// The privacy policy page, and mail to its address: forwarded to the operator, or bounced,
// never dropped.

import assert from "node:assert/strict";
import test from "node:test";

import { receivePrivacyMail } from "./src/privacy_mail.ts";
import { renderPrivacyPage } from "@browsish/control-plane/privacy_page";

const env = { PRIVACY_EMAIL: "privacy@example.com", PRIVACY_FORWARD_TO: "operator@example.net" };

/** An Email Routing message that notes what the handler did with it. */
function message(to, { forward = async () => {}, canBeForwarded = true } = {}) {
  const done = { forwarded: [], rejected: null };
  return {
    done,
    from: "someone@example.org",
    to,
    canBeForwarded,
    headers: new Headers(),
    async forward(rcpt, headers) {
      await forward(rcpt);
      done.forwarded.push({ rcpt, marker: headers?.get("X-Browsish-Privacy") });
    },
    setReject(reason) {
      done.rejected = reason;
    },
  };
}

test("privacy mail is forwarded to the operator, marked", async () => {
  const m = message("Privacy@Example.com");
  await receivePrivacyMail(m, env);
  assert.deepEqual(m.done, { forwarded: [{ rcpt: "operator@example.net", marker: "1" }], rejected: null });
});

test("mail to any other address is refused", async () => {
  const m = message("someone-else@example.com");
  await receivePrivacyMail(m, env);
  assert.deepEqual(m.done.forwarded, []);
  assert.match(m.done.rejected, /No such mailbox/);
});

test("without somewhere to forward it, the sender gets a bounce", async () => {
  for (const [what, e, opts] of [
    ["no destination", { PRIVACY_EMAIL: env.PRIVACY_EMAIL }, {}],
    ["not forwardable", env, { canBeForwarded: false }],
    ["forwarding failed", env, { forward: async () => { throw new Error("destination not verified"); } }],
  ]) {
    const m = message(env.PRIVACY_EMAIL, opts);
    await receivePrivacyMail(m, e);
    assert.deepEqual(m.done.forwarded, [], what);
    assert.match(m.done.rejected, /cannot take mail right now/, what);
  }
});

test("a deployment without a privacy address takes no mail", async () => {
  const m = message("privacy@example.com");
  await receivePrivacyMail(m, {});
  assert.match(m.done.rejected, /No such mailbox/);
});

test("the policy names the deployment's operator and privacy address", async () => {
  const res = renderPrivacyPage(
    { PRIVACY_OPERATOR: "Ada <Lovelace>", PRIVACY_EMAIL: "privacy@example.com" },
    "signin.example.com",
  );
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/html/);
  const html = await res.text();
  assert.match(html, /Browsish is run by Ada &lt;Lovelace&gt;/);
  assert.match(html, /<a href="mailto:privacy@example.com">privacy@example.com<\/a>/);
  assert.match(html, /You sign in through signin\.example\.com/);
  assert.match(html, /deleted after 7 days/);
});

test("without those settings the policy still reads, naming no one", async () => {
  const html = await renderPrivacyPage({}, "signin.example.com").text();
  assert.match(html, /Browsish is run by its operator/);
  assert.doesNotMatch(html, /mailto:/);
});
