// The words of "Only our organisation's AI" (ai-access.ts), apart: the
// company page and customer-data.ts show them without the rest.

export const AI_ACCESS_LABEL = "Only our organisation's AI";

/** A refused call's error: why, what to do, who to ask. Without the
 *  company's name: some calls give an id, or no company at all. Only for
 *  someone in the company (else: not found, as for any other name). */
export const MANAGED_REFUSAL = "This company allows access only through auto-connect. Sign in through auto-connect to use it. An admin of the company can help with that.";

/** In place of such a company's name where something else is about it too
 *  (an address that stops, a deleted company that can come back) */
export const CLOSED_NAME = "a company that allows access only through auto-connect";

/** Why it can't be turned on: the company sells through its owner's own
 *  Stripe account, which the owner's other companies read too */
export const SHARING_FIRST = "Move this company to its own Stripe account first (setupPayments with own): its payments run on its owner's account, which their other companies read too.";
