// The words of "Only our organisation's AI" (ai-access.ts), apart: the
// company page and customer-data.ts show them without the rest.

export const AI_ACCESS_LABEL = "Only our organisation's AI";

/** A refused call's error: why, and who to ask */
export const managedRefusal = (companyName: string): string =>
  `Nothing was done: ${companyName} works only with its own organisation's AI (Claude, through the company's Claude organisation), not with this connection. Use that, or ask an admin of ${companyName}.`;

/** listCompanies' line for such a company */
export const closedLine = (companyName: string): string => `Only ${companyName}'s own organisation's AI reaches it (Claude, through its Claude organisation), not this connection. Ask an admin of ${companyName}.`;

/** Why it can't be turned on: the company sells through its owner's own
 *  Stripe account, which the owner's other companies read too */
export const SHARING_FIRST = "Move this company to its own Stripe account first (setupPayments with own): its payments run on its owner's account, which their other companies read too.";

/** A routine trigger's status while its events wait for it (routine-triggers.ts) */
export const ROUTINE_WAIT = "waiting: this company takes only its own organisation's AI";
