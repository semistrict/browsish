/** Live Browsish handoff progress push sent from the service worker to open extension pages. */
export const BROWSISH_HANDOFF_PROGRESS_MESSAGE = "browsish_handoff_progress" as const;

/** External message sent by Browsish's sign-in page (`externally_connectable`) to request a one-time handoff code. */
export const BROWSISH_AUTH_HANDOFF_MESSAGE = "browsish_auth_handoff" as const;
