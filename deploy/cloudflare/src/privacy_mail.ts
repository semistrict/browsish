// Mail to the deployment's privacy address (`PRIVACY_EMAIL`, the contact the privacy policy
// gives). Email Routing sends it to this Worker, which forwards it to the operator's inbox
// (`PRIVACY_FORWARD_TO`, a destination address verified in Email Routing). Mail that cannot be
// forwarded is rejected, so its sender gets a bounce instead of silence.

export interface PrivacyMailEnv {
  /** The privacy contact address, shown on /privacy and routed to this Worker. */
  PRIVACY_EMAIL?: string;
  /** Where privacy mail is forwarded: a verified Email Routing destination. */
  PRIVACY_FORWARD_TO?: string;
}

/** Receives one message from Email Routing. */
export async function receivePrivacyMail(
  message: ForwardableEmailMessage,
  env: PrivacyMailEnv,
): Promise<void> {
  const contact = env.PRIVACY_EMAIL?.trim().toLowerCase();
  const destination = env.PRIVACY_FORWARD_TO?.trim();
  if (!contact || message.to.trim().toLowerCase() !== contact) {
    message.setReject("No such mailbox.");
    return;
  }
  if (!destination || !message.canBeForwarded) {
    console.error(`privacy mail from ${message.from} not forwarded: no destination`);
    message.setReject("This mailbox cannot take mail right now; please try again later.");
    return;
  }
  try {
    await message.forward(destination, new Headers({ "X-Browsish-Privacy": "1" }));
  } catch (err) {
    console.error(`privacy mail from ${message.from} not forwarded:`, err);
    message.setReject("This mailbox cannot take mail right now; please try again later.");
  }
}
