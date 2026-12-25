import { z } from "zod";

/**
 * What lets loopin into a shared tab, and so how long its access lasts:
 * - `saved`: the user allowed the site for good, in every tab, until they remove the grant.
 * - `temporary`: the user shared this one tab, which ends once it leaves the site.
 * - `permanent`: the browser gives loopin every site (Loopin for Mac, the desktop browser, Browsish).
 *
 * Agents from before 0.15.0 never report it, so a missing grant means unknown, not none.
 */
export const TabGrantSchema = z.enum(["saved", "temporary", "permanent"]);
export type TabGrant = z.infer<typeof TabGrantSchema>;
